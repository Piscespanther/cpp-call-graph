/**
 * 引用查找：给**没有调用层级**的符号兜底。
 *
 * 为什么需要它：调用层级只建立在可调用符号（函数、方法、构造函数、运算符）上。
 * 宏定义、typedef/using 别名、结构体/类/枚举名、枚举成员、字段、变量这些符号
 * 在 clangd 与 cpptools 上都拿不到 `prepareCallHierarchy` 结果 —— 但「谁引用了它」
 * 这件事是有意义的，于是走引用查找（`vscode.executeReferenceProvider`），
 * 结果与调用层级同形：根 = 该符号，第一层 = **引用点所在的函数**。
 *
 * 关键设计：第一层用 `prepareCallHierarchy` 在**引用点位置**再问一次，
 * 于是拿到的是那个外层函数的**真实** `CallHierarchyItem` —— 它可继续展开、
 * 可双击跳转，与正常调用层级的那一层完全一样。图/布局/会话层都不需要改。
 */
import * as vscode from 'vscode';
import { Answer } from './relations';
import { pickByChoice } from './callHierarchy';
import { isCancellation, logInfo, logWarn } from '../util/log';

/** 引用点数量上限：宏常被广泛使用，避免一次抓回上千个把画布撑爆。 */
export const MAX_REFERENCE_HITS = 200;

/**
 * 引用点处理的并发度。
 *
 * 请求数在 2026-12-08 之后已经按「同一个外层函数只问一次」收敛过，
 * 所以这里的并发调高到 10 仍然温和：200 个引用点、40 个外层函数 = 40 次往返，
 * 4 批就能发完。取消在**每批之间**检查一次（数百毫秒内生效）。
 */
export const REFERENCE_CONCURRENCY = 10;

/** 文本搜索兜底时只扫这些后缀（C/C++ 头文件与源文件）。 */
const TEXT_SEARCH_INCLUDE = '**/*.{c,cc,cpp,cxx,c++,h,hh,hpp,hxx,h++,inl,ipp,tpp}';

export interface ReferenceHit {
  uri: vscode.Uri;
  /** 引用那一行的行号（0 基），与 VS Code 的 Position.line 一致。 */
  line: number;
  /** 命中处的字符列（0 基）。 */
  character: number;
}

export interface RootSymbol {
  name: string;
  /** 悬停/占位用的补充信息，例如宏定义那一行的原文。 */
  detail?: string;
  kind: vscode.SymbolKind;
  range: vscode.Range;
  selectionRange: vscode.Range;
}

export interface ReferenceResolution {
  root: vscode.CallHierarchyItem;
  answers: Answer[];
  /** 结果来源：语言服务的引用，还是退化的文本搜索。 */
  source: 'languageService' | 'textSearch';
  /** 被丢弃的引用点数量（超过上限时）。 */
  dropped: number;
}

/** C 标识符：字母/下划线开头，可含数字。 */
function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

/**
 * 取光标处的标识符。
 *
 * 光标常见地停在标识符**右边一位**（点完词尾），所以先左收一格再判断 ——
 * 与 callHierarchy 里「左右各试若干列」的做法同源，只是这里一次定位。
 */
export function wordAt(
  document: vscode.TextDocument,
  position: vscode.Position
): { word: string; range: vscode.Range } | undefined {
  const text = document.lineAt(position.line).text;
  let index = Math.min(position.character, text.length);
  if (!isIdentChar(text[index]) && index > 0 && isIdentChar(text[index - 1])) {
    index -= 1;
  }
  if (!isIdentChar(text[index])) {
    return undefined;
  }
  let start = index;
  let end = index + 1;
  while (start > 0 && isIdentChar(text[start - 1])) {
    start -= 1;
  }
  while (end < text.length && isIdentChar(text[end])) {
    end += 1;
  }
  const word = text.slice(start, end);
  // 纯数字不是标识符（光标停在字面量上时不兜底）
  if (!/^[A-Za-z_]/.test(word)) {
    return undefined;
  }
  return { word, range: new vscode.Range(position.line, start, position.line, end) };
}

/**
 * 该标识符在当前文件里是不是宏定义，以及是不是**函数式宏**（名字后面紧跟左括号）。
 *
 * 只扫当前文件：宏定义跨文件的情况（`-D` 定义的、写在别处的）交给语言服务的引用查询，
 * 拿不到就如实返回空，不做跨文件文本猜测。
 */
export function macroShapeOf(
  document: vscode.TextDocument,
  word: string
): { functionLike: boolean; line: number; text: string } | undefined {
  // ⚠️ 末尾必须是**负**前瞻：正向前瞻 `(?=[^A-Za-z0-9_])` 在行尾（后面没有字符）时失败，
  // 于是 `#define DEBUG`（对象式宏、宏体为空、行尾无空白）不被判定为宏 ——
  // 文本搜索兜底与「定义行不算引用者」两条会同时失效。
  const pattern = new RegExp(`^\\s*#\\s*define\\s+${word}(\\s*\\(|(?![A-Za-z0-9_]))`);
  for (let line = 0; line < document.lineCount; line += 1) {
    const text = document.lineAt(line).text;
    if (!/#\s*define/.test(text)) {
      continue;
    }
    const match = pattern.exec(text);
    if (match) {
      return {
        // 名字后面紧跟 '(' → 函数式宏；否则是对象式宏
        functionLike: (match[1] ?? '').includes('('),
        line,
        text: text.trim(),
      };
    }
  }
  return undefined;
}

/** 文件内符号树里包含该位置的最内层符号（用于给非可调用符号定图标与名字）。 */
function innermostSymbol(
  symbols: readonly vscode.DocumentSymbol[],
  position: vscode.Position
): vscode.DocumentSymbol | undefined {
  for (const symbol of symbols) {
    const range = symbol.range ?? symbol.selectionRange;
    if (!range || !range.contains(position)) {
      continue;
    }
    const inner = symbol.children?.length
      ? innermostSymbol(symbol.children, position)
      : undefined;
    return inner ?? symbol;
  }
  return undefined;
}

/** 语言服务的引用查询（同一个位置可能要多试几个偏移，见 callHierarchy 的说明）。 */
async function queryReferences(
  document: vscode.TextDocument,
  positions: vscode.Position[]
): Promise<ReferenceHit[]> {
  const hits: ReferenceHit[] = [];
  const seen = new Set<string>();
  for (const position of positions) {
    let list: vscode.Location[] | undefined;
    try {
      list = await vscode.commands.executeCommand<vscode.Location[]>(
        'vscode.executeReferenceProvider',
        document.uri,
        position
      );
    } catch (error) {
      // ⚠️ 不能静默跳过：吞掉异常会让「语言服务报错」在下游被当成「这里没有引用」，
      // 用户与排查者看到的都是一个错误结论（输出通道里连一行线索都没有）。
      // 但**取消类**错误除外：窗口重载时每个在途请求都会以 Canceled 结束，逐条告警只是噪音。
      if (!isCancellation(error)) {
        logWarn(
          `引用查询失败（${document.uri.fsPath} @ ${position.line + 1}:${position.character + 1}）：${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
      continue;
    }
    for (const location of list ?? []) {
      const range = location.range ?? (location as unknown as { targetRange?: vscode.Range }).targetRange;
      if (!range) {
        continue;
      }
      const key = `${location.uri.toString()}#${range.start.line}:${range.start.character}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      hits.push({ uri: location.uri, line: range.start.line, character: range.start.character });
    }
    if (hits.length > 0) {
      break;
    }
  }
  return hits;
}

/** 文本搜索兜底：语言服务不给宏引用时（例如索引未就绪）退到按词搜索。 */
async function textSearch(word: string): Promise<ReferenceHit[]> {
  const workspace = vscode.workspace as unknown as {
    findTextInFiles?: (
      query: { pattern: string; isRegExp?: boolean; isCaseSensitive?: boolean },
      options: { maxResults?: number; include?: string },
      callback: (result: { uri: vscode.Uri; matches?: Array<{ range: vscode.Range }> }) => void
    ) => Thenable<unknown>;
  };
  if (typeof workspace.findTextInFiles !== 'function') {
    return [];
  }
  const hits: ReferenceHit[] = [];
  await workspace.findTextInFiles(
    { pattern: `\\b${word}\\b`, isRegExp: true, isCaseSensitive: true },
    { maxResults: MAX_REFERENCE_HITS, include: TEXT_SEARCH_INCLUDE },
    (result) => {
      for (const match of result.matches ?? []) {
        hits.push({
          uri: result.uri,
          line: match.range.start.line,
          character: match.range.start.character,
        });
      }
    }
  );
  return hits;
}

/**
 * 读某一行原文（引用点那一行，用于界面上的「引用发生处」）。
 *
 * ⚠️ 刻意**不用** `openTextDocument`：那会把文档塞进 `workspace.textDocuments` 并由宿主
 * 一直持有它的 model —— 一次宏的文本搜索可能命中几十上百个文件，只为读一行就把它们
 * 全留在内存里。这里改为：优先用**已经打开**的文档，否则用 `workspace.fs` 读一次并按行切。
 *
 * ⚠️ 缓存里存的是**读取的 Promise**，不是读好的行数组：引用查找是并发批处理的
 * （`REFERENCE_CONCURRENCY`），同一批里落在同一个文件的多个引用点会同时到达这里。
 * 存值的话，`cache.has()` 与 `await readLines()` 之间是异步让渡点，它们会同时看到
 * 「缓存里还没有」，于是同一个文件被整读好几遍（宏在同一头文件里被引用十几次是常态）；
 * 存 Promise 则后到者直接复用同一个读取过程。
 */
async function lineTextOf(
  hit: ReferenceHit,
  cache: Map<string, Promise<string[] | undefined>>
): Promise<string> {
  const key = hit.uri.toString();
  let pending = cache.get(key);
  if (!pending) {
    pending = readLines(hit.uri);
    cache.set(key, pending);
  }
  const lines = await pending;
  const text = lines?.[hit.line];
  return typeof text === 'string' ? text.trim().slice(0, 120) : '';
}

/** 取一个文件的全部行：已打开的直接读，否则 fs 读一次（失败返回 undefined）。 */
async function readLines(uri: vscode.Uri): Promise<string[] | undefined> {
  const open = vscode.workspace.textDocuments.find(
    (document) => document.uri.toString() === uri.toString()
  );
  if (open) {
    const lines: string[] = [];
    for (let index = 0; index < open.lineCount; index += 1) {
      lines.push(open.lineAt(index).text);
    }
    return lines;
  }
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(bytes).toString('utf8').split(/\r?\n/);
  } catch (error) {
    if (!isCancellation(error)) {
      logWarn(
        `读取引用所在文件失败（${uri.fsPath}）：${error instanceof Error ? error.message : String(error)}`
      );
    }
    return undefined;
  }
}

/** 文档符号树的缓存（同一个文件只问一次语言服务）。 */
type SymbolCache = Map<string, readonly vscode.DocumentSymbol[] | undefined>;

async function symbolsOf(uri: vscode.Uri, cache: SymbolCache): Promise<readonly vscode.DocumentSymbol[]> {
  const key = uri.toString();
  if (!cache.has(key)) {
    let symbols: readonly vscode.DocumentSymbol[] | undefined;
    try {
      symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
        'vscode.executeDocumentSymbolProvider',
        uri
      );
    } catch (error) {
      if (!isCancellation(error)) {
        logWarn(
          `取文档符号失败（${uri.fsPath}）：${error instanceof Error ? error.message : String(error)}`
        );
      }
      symbols = undefined;
    }
    cache.set(key, symbols);
  }
  return cache.get(key) ?? [];
}

/**
 * 把引用点收敛成一层「节点」：每个引用点先问一次 `prepareCallHierarchy`
 * （拿到包含它的函数），拿不到再退到文件符号树（拿非可调用符号，例如全局初始化表达式）。
 * 同一个符号的多个引用点合并成一个节点，`callSite` 记第一次引用的位置。
 */
async function answersFromHits(
  hits: ReferenceHit[],
  isCancelled: () => boolean = () => false,
  symbolCache: SymbolCache = new Map()
): Promise<Answer[]> {
  const byKey = new Map<string, Answer>();
  const textCache: Map<string, Promise<string[] | undefined>> = new Map();

  /**
   * 处理一个引用点，产出（可能为空）的答案。纯函数式，便于并发调用。
   *
   * ⚠️ 顺序很关键（用户 2026-12-09 的真机日志：153 个引用点耗时 8.2 秒）：
   * **先看文档符号树**，能拿到「包含该引用点的函数」就直接用它构造 item，
   * 不再为每个引用点问一次 `prepareCallHierarchy`。
   * 符号树是每个文件一次（本函数已缓存），而 `prepareCallHierarchy` 是真机上的大头
   * （宏使用处 clangd 每次约 50 ms 以上）；153 个点逐点问就是 8 秒的来源。
   * 只有符号树里也找不到（引用落在宏体 / 全局初始化 / `#if` 条件里）才退回 prepare，
   * 且总次数有预算（见 `prepareBudget`），避免异常工程把等待拉成分钟级。
   */
  const resolveHit = async (
    hit: ReferenceHit,
    allowPrepare: boolean
  ): Promise<Answer | undefined> => {
    const position = new vscode.Position(hit.line, hit.character);
    let item: vscode.CallHierarchyItem | undefined;
    const symbol = innermostSymbol(await symbolsOf(hit.uri, symbolCache), position);
    if (symbol) {
      item = new vscode.CallHierarchyItem(
        symbol.kind,
        symbol.name,
        '',
        hit.uri,
        symbol.range ?? symbol.selectionRange,
        symbol.selectionRange ?? symbol.range
      );
    } else if (allowPrepare) {
      try {
        const prepared = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>(
          'vscode.prepareCallHierarchy',
          hit.uri,
          position
        );
        // 与主路径同一套挑选规则：同一个位置可能返回多个 item（各自的 selectionRange 不同），
        // 取第一个可能拿到离光标更远的那个符号 —— 这里必须复用 pickByChoice。
        item = pickByChoice(prepared ?? [], position);
      } catch {
        item = undefined;
      }
    }
    const text = await lineTextOf(hit, textCache);
    if (!item) {
      // 连符号都拿不到：以「这一行的原文」占位，至少让用户看到引用点在这里
      const name = text.length > 0 ? text : `${hit.uri.fsPath.split(/[\\/]/).pop() ?? ''}:${hit.line + 1}`;
      const range = new vscode.Range(position, position);
      item = new vscode.CallHierarchyItem(
        // Object 会落到节点类型映射的兜底（other），与正常图里认不出的符号同一处理
        vscode.SymbolKind.Object,
        name,
        '',
        hit.uri,
        range,
        range
      );
    }
    return { item, callSite: { uri: hit.uri, line: hit.line, text } };
  };

  /** 退回 `prepareCallHierarchy` 的总预算：超出后剩下的引用点直接用行文本占位。 */
  const prepareBudget = { left: 40 };

  // 先按「包含该引用点的最内层符号」分组（每个文件只问一次符号树，已缓存）。
  // 同一个函数体里的 N 处引用只需要 **1 个节点**：这就是「提速」的关键（用户 2026-12-08 第 4 条）。
  // ⚠️ 符号树必须**按文件并发**取（用户 2026-12-09 真机：153 个引用点 8.2 秒）：
  // 旧写法逐个引用点 `await symbolsOf(...)`，一个文件的符号树要几百毫秒，
  // 153 个点顺序等待就把总时间拉到了秒级。现在每个文件只问一次、文件之间并发。
  const groups = new Map<string, { hit: ReferenceHit; hits: ReferenceHit[] }>();
  const byFile = new Map<string, { uri: vscode.Uri; hits: ReferenceHit[] }>();
  for (const hit of hits) {
    const key = hit.uri.toString();
    const bucket = byFile.get(key);
    if (bucket) {
      bucket.hits.push(hit);
    } else {
      byFile.set(key, { uri: hit.uri, hits: [hit] });
    }
  }
  const addToGroup = (hit: ReferenceHit, symbol: vscode.DocumentSymbol | undefined): void => {
    const key = symbol
      ? `${hit.uri.toString()}#${symbol.selectionRange.start.line}:${symbol.selectionRange.start.character}`
      : `#${hit.uri.toString()}#${hit.line}:${hit.character}`;
    const group = groups.get(key);
    if (group) {
      group.hits.push(hit);
    } else {
      groups.set(key, { hit, hits: [hit] });
    }
  };
  const fileBuckets = [...byFile.values()];
  for (let start = 0; start < fileBuckets.length; start += REFERENCE_CONCURRENCY) {
    if (isCancelled()) {
      break;
    }
    const batch = fileBuckets.slice(start, start + REFERENCE_CONCURRENCY);
    await Promise.all(
      batch.map(async (bucket) => {
        const symbols = await symbolsOf(bucket.uri, symbolCache);
        for (const hit of bucket.hits) {
          addToGroup(
            hit,
            innermostSymbol(symbols, new vscode.Position(hit.line, hit.character))
          );
        }
      })
    );
  }
  const representatives = [...groups.values()];

  // 小并发：纯串行时数十次串行往返，等待时间随分组数线性增长。
  // 每批 10 个（口语服务对并发很宽容，且每个分组只问一次），**每批之间**检查一次取消 ——
  // 比"每个引用点之间"粗一点，但足以让「取消」在几百毫秒内生效。
  for (let start = 0; start < representatives.length; start += REFERENCE_CONCURRENCY) {
    if (isCancelled()) {
      break;
    }
    const batch = representatives.slice(start, start + REFERENCE_CONCURRENCY);
    const answers = await Promise.all(
      batch.map(async (group) => {
        const allowPrepare = prepareBudget.left > 0;
        if (allowPrepare) {
          prepareBudget.left -= 1;
        }
        const answer = await resolveHit(group.hit, allowPrepare);
        if (!answer) {
          return undefined;
        }
        // 整组的引用点都算这个节点的发生点（供「×N」与悬停行号使用）
        const sites: Array<{ uri: vscode.Uri; line: number; text: string }> = [];
        for (const hit of group.hits) {
          sites.push({ uri: hit.uri, line: hit.line, text: await lineTextOf(hit, textCache) });
        }
        answer.callSites = sites;
        answer.callSite = sites[0];
        return answer;
      })
    );
    // 按批内顺序合并，保证 callSite 取「第一次引用」的语义可复现（并发完成顺序不稳定）
    for (const answer of answers) {
      if (!answer) {
        continue;
      }
      const identity = `${answer.item.uri.toString()}#${answer.item.kind}#${answer.item.name}#${
        answer.item.selectionRange.start.line
      }`;
      const existing = byKey.get(identity);
      if (existing !== undefined) {
        // 同一个外层函数被引用了多次（用户 2026-12-08）：不新增节点，
        // 把这次的引用点并入它的 `callSites`（每个引用点一行，供「×N」与悬停使用）。
        const sites = answer.callSites ?? (answer.callSite !== undefined ? [answer.callSite] : []);
        if (sites.length > 0) {
          existing.callSites = [
            ...(existing.callSites ?? (existing.callSite !== undefined ? [existing.callSite] : [])),
            ...sites,
          ];
        }
        continue;
      }
      byKey.set(identity, answer);
    }
  }
  return [...byKey.values()];
}

/**
 * 入口：给定光标位置，返回「根符号 + 第一层引用者」。
 *
 * 返回 `undefined` 表示这里既没有调用层级、也没有可用的引用（例如光标在关键字、
 * 字面量、注释或空白处）—— 调用方按原来的方式静默记日志即可。
 */
export async function resolveByReferences(
  document: vscode.TextDocument,
  position: vscode.Position,
  isCancelled: () => boolean = () => false
): Promise<ReferenceResolution | undefined> {
  const found = wordAt(document, position);
  if (!found) {
    return undefined;
  }
  const { word, range } = found;
  const macro = macroShapeOf(document, word);

  // 先问语言服务（权威）：宏、类型、变量、枚举成员等都可能给引用
  let hits = await queryReferences(document, [
    new vscode.Position(range.start.line, range.start.character),
    position,
    new vscode.Position(range.start.line, range.end.character),
  ]);
  if (isCancelled()) {
    return undefined;
  }
  let source: ReferenceResolution['source'] = 'languageService';
  if (hits.length === 0) {
    // 只有确认是宏才退到文本搜索：否则会命中同名标识符，噪声太大
    if (!macro) {
      return undefined;
    }
    hits = await textSearch(word);
    source = 'textSearch';
    if (hits.length === 0) {
      return undefined;
    }
  }

  // 定义处不算「引用者」：`#define FOO …` 这一行必然包含 FOO（文本搜索一定命中它，
  // 语言服务的引用查询通常也会带上定义处）。留着会多出一个名字是整行原文的假引用者。
  if (macro) {
    const selfKey = `${document.uri.toString()}#${macro.line}`;
    hits = hits.filter((hit) => `${hit.uri.toString()}#${hit.line}` !== selfKey);
    if (hits.length === 0) {
      return undefined;
    }
  }

  const dropped = Math.max(0, hits.length - MAX_REFERENCE_HITS);
  const limited = hits.slice(0, MAX_REFERENCE_HITS);
  const symbolCache: SymbolCache = new Map();
  // 耗时留痕（用户 2026-10-17「子级特别多时展开偏慢」）：这一层是**唯一按引用点个数
  // 线性付出语言服务往返**的地方（每个引用点一次 `prepareCallHierarchy`），压测里
  // 宿主的排序 + 布局只要 0.3 ms，所以真机上慢就慢在这里。
  // 只在「确实值得看一眼」时记一条，免得正常的小展开也刷屏。
  const resolveStarted = Date.now();
  const answers = await answersFromHits(limited, isCancelled, symbolCache);
  const resolveElapsed = Date.now() - resolveStarted;
  if (limited.length >= 50 || resolveElapsed >= 200) {
    logInfo(
      `引用兜底：${limited.length} 个引用点 → ${answers.length} 个节点，` +
        `耗时 ${resolveElapsed} ms（按外层符号分组后，每批 ${REFERENCE_CONCURRENCY} 个并发）。`
    );
  }
  if (answers.length === 0 || isCancelled()) {
    return undefined;
  }

  // 非宏符号：问一次符号树，拿它的真实类型（图标与正常图同款）。
  // 复用上面那份缓存，避免同一个文件被问两次。
  const symbolAtCursor = macro
    ? undefined
    : innermostSymbol(
        await symbolsOf(document.uri, symbolCache),
        new vscode.Position(range.start.line, range.start.character)
      );
  // 根符号的类型（决定方框角标，复用现有图标集，不引入新图标）：
  //   函数式宏 → 与函数同款；对象式宏 → 与常量同款；
  //   其余符号（类型、变量、枚举成员…）用符号树给出的真实类型，与正常图一致
  const kind = macro
    ? macro.functionLike
      ? vscode.SymbolKind.Function
      : vscode.SymbolKind.Constant
    : symbolAtCursor?.kind ?? vscode.SymbolKind.Constant;
  const definitionLine = macro
    ? macro.line
    : symbolAtCursor?.selectionRange.start.line ?? range.start.line;
  const root = new vscode.CallHierarchyItem(
    kind,
    word,
    macro?.text ?? '',
    document.uri,
    macro
      ? new vscode.Range(definitionLine, 0, definitionLine, document.lineAt(definitionLine).text.length)
      : symbolAtCursor?.range ?? range,
    symbolAtCursor?.selectionRange ?? range
  );
  return { root, answers, source, dropped };
}
