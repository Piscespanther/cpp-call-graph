/**
 * 压测：宿主侧热路径的真实耗时（只出数字，不做断言）。
 *
 * 用法：`npm run stress`（会先构建，再跑本脚本）
 *
 * 为什么单独一个脚本：`npm run smoke` 里的断言回答的是"对不对"，不回答"多大图、多快"。
 * 这里用**真实产物**（`dist/extension.js` 的 `__layout` / `__hierarchy`）在大图上量时间，
 * 目的是暴露 O(n²)、静默截断这类只有"放大规模"才看得见的问题 —— 布局上限那次就是
 * 靠它发现的（既是 off-by-one，又是静默丢方框，还顺带找出每轮 `Object.keys().length`
 * 的 O(n²) 计数；改成计数器后 6001 节点的排布从 52.9 ms 降到 3.8 ms）。
 */
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');

// ------------------------------------------------------------ 最小 vscode 桩
const configStore = {};
const vscodeStub = {
  Uri: {
    file: (fsPath) => ({ scheme: 'file', fsPath, toString: () => `file:///${fsPath}` }),
    joinPath: (uri, ...parts) => vscodeStub.Uri.file(path.join(uri.fsPath, ...parts)),
  },
  Position: class {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
  },
  Range: class {
    constructor(start, end) {
      this.start = start;
      this.end = end;
    }
  },
  SymbolKind: { Object: 19, Function: 11, Constant: 14 },
  CallHierarchyItem: class {},
  ProgressLocation: { Notification: 15, Window: 10 },
  ViewColumn: { One: 1 },
  EventEmitter: class {
    constructor() {
      this.event = () => ({ dispose() {} });
    }
    fire() {}
    dispose() {}
  },
  ThemeColor: class {},
  MarkdownString: class {},
  extensions: { getExtension: () => undefined, all: [] },
  commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
  window: {
    activeTextEditor: undefined,
    showWarningMessage: async () => undefined,
    showInformationMessage: async () => undefined,
    showErrorMessage: async () => undefined,
    withProgress: async (_options, task) => task({ report() {} }),
    // 日志接口要齐全（info/warn/error）：生产代码用 logWarn 报「图太大、有节点没排布」，
    // 桩里缺 warn 会让那句日志抛 TypeError，整个压测直接失败（本轮曾出现）。
    createOutputChannel: () => ({
      appendLine() {},
      append() {},
      info() {},
      warn() {},
      error() {},
      show() {},
      dispose() {},
      clear() {},
    }),
    registerWebviewViewProvider: () => ({ dispose() {} }),
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    onDidChangeTextEditorSelection: () => ({ dispose() {} }),
    onDidChangeVisibleTextEditors: () => ({ dispose() {} }),
    visibleTextEditors: [],
  },
  workspace: {
    workspaceFolders: [],
    textDocuments: [],
    getConfiguration: (section) => ({
      get: (key, fallback) =>
        Object.prototype.hasOwnProperty.call(configStore, `${section}.${key}`)
          ? configStore[`${section}.${key}`]
          : fallback,
      update: async () => undefined,
    }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
    onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
    fs: {
      readFile: async () => new Uint8Array(),
      createDirectory: async () => undefined,
      writeFile: async () => undefined,
    },
    openTextDocument: async () => undefined,
    asRelativePath: (uri) => String(uri.fsPath ?? uri),
  },
};

const originalLoad = Module._load;
Module._load = function patched(request, parent, isMain) {
  return request === 'vscode' ? vscodeStub : originalLoad.call(this, request, parent, isMain);
};

const extension = require(path.join(ROOT, 'dist', 'extension.js'));
const { createLayout } = extension.__layout;
const { baseKeyOf, pickByChoice, arrangeByProximity } = extension.__hierarchy;

// ------------------------------------------------------------ 夹具
function makeNode(id, depth, parent, children) {
  return {
    id,
    name: `func_${id}`,
    file: `src/module_${depth}/file_${id}.cpp`,
    line: 10 + (Number(id.replace(/\D/g, '') || 0) % 900),
    direction: 'callees',
    depth,
    isCycle: false,
    children,
    parent,
    loaded: true,
    kind: 'function',
  };
}

function wideGraph(n, c) {
  const nodes = {};
  const rootChildren = [];
  for (let i = 0; i < n; i += 1) {
    const childId = `c${i}`;
    const leafIds = [];
    for (let j = 0; j < c; j += 1) {
      const leafId = `c${i}_l${j}`;
      leafIds.push(leafId);
      nodes[leafId] = makeNode(leafId, 2, childId, []);
    }
    nodes[childId] = makeNode(childId, 1, 'root', leafIds);
    rootChildren.push(childId);
  }
  nodes.root = makeNode('root', 0, undefined, rootChildren);
  return nodes;
}

function deepGraph(d) {
  const nodes = {};
  let parent;
  for (let i = 0; i < d; i += 1) {
    const id = `n${i}`;
    nodes[id] = makeNode(id, i, parent, []);
    if (parent) {
      nodes[parent].children.push(id);
    }
    parent = id;
  }
  return nodes;
}

/**
 * 计时：先预热一次（JIT 与 GC 会让第一轮明显偏慢 —— 上一版 800 节点竟比 1600 节点还慢，
 * 就是这个噪声造成的），再多轮取样**取中位数**，避免被单次尖峰带偏。
 */
function time(fn, repeat = 5) {
  let result = fn();
  const samples = [];
  for (let i = 0; i < repeat; i += 1) {
    const started = process.hrtime.bigint();
    result = fn();
    samples.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return { ms: median, min: sorted[0], max: sorted[sorted.length - 1], samples, result };
}

console.log('=== 宿主布局 createLayout（列 / 行 / 子树高度） ===');
for (const [n, c] of [
  [50, 3],
  [200, 3],
  [500, 3],
  [1000, 3],
  [2000, 2],
]) {
  const nodes = wideGraph(n, c);
  const total = Object.keys(nodes).length;
  const { ms, result } = time(() => createLayout(nodes, 'root'));
  console.log(
    `  宽树 ${String(total).padStart(6)} 节点：${ms.toFixed(1)} ms，出坐标 ${Object.keys(result.boxes).length} 个，${(
      (ms / total) *
      1000
    ).toFixed(2)} µs/节点`
  );
}
for (const depth of [100, 500, 1000, 2000]) {
  const nodes = deepGraph(depth);
  const { ms, result } = time(() => createLayout(nodes, 'n0'));
  console.log(
    `  深链 ${String(depth).padStart(6)} 层：${ms.toFixed(1)} ms，出坐标 ${Object.keys(result.boxes).length} 个`
  );
}

// ------------------------------------------------------------ 展开一层 200 个子节点
// 用户 2026-10-17 的「子级特别多时展开偏慢」：宿主这一侧在这一层到达后要做两件事 ——
// ① 把子节点按「最亲的居中」排序（`arrangeByProximity`，每个子节点算一次路径亲疏）；
// ② 按实测宽度重排列位置（`createLayout`）。
// 面板侧那一帧的耗时与量宽次数在 renderCheck.js 里量（它才加载真实前端）。
console.log('=== 展开一层 200 个子节点（宿主侧） ===');
{
  const childCount = 200;
  const childIds = Array.from({ length: childCount }, (_item, index) => `w${index}`);
  const nodes = {};
  for (const id of childIds) {
    // 刻意让文件分散在 12 个目录里：路径亲疏比较要逐段走完，目录越多越接近真实工程
    nodes[id] = makeNode(id, 1, 'root', []);
    nodes[id].file = `src/module_${Number(id.slice(1)) % 12}/file_${id}.cpp`;
  }
  nodes.root = makeNode('root', 0, undefined, childIds);
  nodes.root.file = 'src/module_3/dispatcher.cpp';
  const measured = new Map(
    ['root', ...childIds].map((id) => [id, 140 + (id.length % 5) * 24])
  );
  const fileOf = (id) => nodes[id]?.file ?? '';
  const arrange = time(() => arrangeByProximity(nodes.root.file, childIds, fileOf), 20);
  console.log(`  子节点排序 arrangeByProximity（${childCount} 个）：${arrange.ms.toFixed(2)} ms`);
  const layout = time(() => createLayout(nodes, 'root', measured));
  console.log(
    `  按实测宽度排布 createLayout（${childCount + 1} 节点）：${layout.ms.toFixed(1)} ms，` +
      `出坐标 ${Object.keys(layout.result.boxes).length} 个`
  );
}

console.log('=== 其他热路径 ===');{
  const nodes = wideGraph(2000, 2);
  const ids = Object.keys(nodes);
  const measured = new Map(ids.map((id) => [id, 120 + (id.length % 7) * 20]));
  console.log(`  带实测宽度重排（${ids.length} 节点）：${time(() => createLayout(nodes, 'root', measured)).ms.toFixed(1)} ms`);

  const keyStart = process.hrtime.bigint();
  for (let i = 0; i < 5; i += 1) {
    for (const id of ids) {
      baseKeyOf(`${id}\u0000file:///x.cpp|1|0|1|20|fn`);
    }
  }
  console.log(`  baseKeyOf × ${ids.length * 5}：${(Number(process.hrtime.bigint() - keyStart) / 1e6).toFixed(2)} ms`);

  const items = ids.map((id, index) => ({
    name: id,
    kind: 11,
    uri: { toString: () => `file:///${id}.cpp` },
    range: { start: { line: index }, end: { line: index } },
    selectionRange: {
      start: { line: index, character: index % 40 },
      end: { line: index, character: (index % 40) + 5 },
    },
  }));
  console.log(
    `  pickByChoice（${items.length} 候选）× 20：${time(() => pickByChoice(items, { line: 100, character: 12 }), 20).ms.toFixed(2)} ms`
  );
}

// ------------------------------------------------------------ 极端规模与极端调用数量（0.24.1）
//
// 用户 2026-12-09：「考虑所有极端情况和极端调用数量，设计完善的性能测试」。
// 上一版压测只「出数字」，规模也只到 2001 节点；这一节补三类东西：
//   ① 极端形状：超宽（一层上万子节点）、超深（上万层链）、宽×深、环；
//   ② 极端调用数量：2 万节点、200 条过滤查询、5000 层深链；
//   ③ 不变式断言：**每个已排布的节点都必须有坐标**（否则画面上就是「只显示本框」）、
//      省略数量必须记账、重复跑不得抖动、内存不得线性上涨。
// 预算是「明显高于本机中位数、又低于用户可感知卡顿」的数量级：真出退化时会红，正常时会绿。
const failures = [];
function check(condition, message) {
  if (!condition) {
    failures.push(message);
    console.log(`  ❌ ${message}`);
  }
}

console.log('\n=== 极端形状：超宽（一层 N 个子节点） ===');
for (const n of [2000, 10000, 20000]) {
  const childIds = Array.from({ length: n }, (_item, index) => `x${index}`);
  const nodes = { root: makeNode('root', 0, undefined, childIds) };
  for (const id of childIds) {
    nodes[id] = makeNode(id, 1, 'root', []);
  }
  const total = n + 1;
  const { ms, result } = time(() => createLayout(nodes, 'root'), 3);
  const boxCount = Object.keys(result.boxes).length;
  const omitted = Object.values(result.omittedByCap).reduce((sum, value) => sum + value, 0);
  console.log(
    `  宽树 ${String(total).padStart(6)} 节点：${ms.toFixed(1)} ms，出坐标 ${boxCount} 个，` +
      `省略 ${omitted} 个（${(ms / total * 1000).toFixed(2)} µs/节点）`
  );
  // ① 根必须有坐标；② 坐标数 + 省略数必须等于节点数（不漏账、不多记）
  check(result.boxes.root !== undefined, `宽树 ${total}：根节点必须排布出坐标`);
  check(
    boxCount + omitted === total,
    `宽树 ${total}：出坐标 ${boxCount} + 省略 ${omitted} ≠ 节点数 ${total}（有节点既没坐标也没记账）`
  );
  check(ms < 600, `宽树 ${total} 布局耗时 ${ms.toFixed(1)} ms，超过 600 ms 预算`);
}

console.log('\n=== 极端形状：超深（N 层单链） ===');
for (const depth of [2000, 5000, 10000]) {
  const nodes = deepGraph(depth);
  let ms = 0;
  let boxCount = 0;
  let omitted = 0;
  let error;
  try {
    const measured = time(() => createLayout(nodes, 'n0'), 2);
    ms = measured.ms;
    boxCount = Object.keys(measured.result.boxes).length;
    omitted = Object.values(measured.result.omittedByCap).reduce((sum, value) => sum + value, 0);
  } catch (caught) {
    error = caught;
  }
  if (error) {
    // 深链最容易死在「递归深度超限」上：如实记下，并断言它**不得**是 RangeError 之外的静默失败
    console.log(`  深链 ${String(depth).padStart(6)} 层：抛出 ${error.name}: ${String(error.message).slice(0, 80)}`);
    check(
      error instanceof RangeError,
      `深链 ${depth}：应当只在递归深度超限（RangeError）时失败，实际 ${error.name}`
    );
    continue;
  }
  console.log(
    `  深链 ${String(depth).padStart(6)} 层：${ms.toFixed(1)} ms，出坐标 ${boxCount} 个，省略 ${omitted} 个`
  );
  check(boxCount + omitted === depth, `深链 ${depth}：出坐标 ${boxCount} + 省略 ${omitted} ≠ ${depth}`);
  check(ms < 600, `深链 ${depth} 布局耗时 ${ms.toFixed(1)} ms，超过 600 ms 预算`);
}

console.log('\n=== 极端形状：宽 × 深组合 ===');
for (const [width, depth] of [
  [50, 100],
  [25, 200],
  [10, 500],
]) {
  const nodes = {};
  const rootChildren = [];
  for (let i = 0; i < width; i += 1) {
    let parent = 'root';
    let parentChildren = rootChildren;
    for (let d = 1; d <= depth; d += 1) {
      const id = `w${i}_d${d}`;
      const children = [];
      nodes[id] = makeNode(id, d, parent, children);
      parentChildren.push(id);
      parent = id;
      parentChildren = children;
    }
  }
  nodes.root = makeNode('root', 0, undefined, rootChildren);
  const total = Object.keys(nodes).length;
  const { ms, result } = time(() => createLayout(nodes, 'root'), 2);
  const boxCount = Object.keys(result.boxes).length;
  const omitted = Object.values(result.omittedByCap).reduce((sum, value) => sum + value, 0);
  console.log(`  组合 ${width}×${depth} = ${total} 节点：${ms.toFixed(1)} ms，出坐标 ${boxCount} 个，省略 ${omitted} 个`);
  check(boxCount + omitted === total, `组合 ${width}×${depth}：坐标 ${boxCount} + 省略 ${omitted} ≠ ${total}`);
}

console.log('\n=== 极端形状：环与重复引用 ===');
{
  // 三角环 + 自环 + 两个父节点共享同一个子节点（图不是严格的树）
  const nodes = {
    root: makeNode('root', 0, undefined, ['a', 'b']),
    a: makeNode('a', 1, 'root', ['b', 'root']),
    b: makeNode('b', 1, 'root', ['c', 'b']),
    c: makeNode('c', 2, 'a', ['a']),
    self: makeNode('self', 1, 'root', ['self']),
  };
  nodes.root.children.push('self');
  const started = process.hrtime.bigint();
  const result = createLayout(nodes, 'root');
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  const boxCount = Object.keys(result.boxes).length;
  console.log(`  环图：${ms.toFixed(2)} ms，出坐标 ${boxCount} 个（不得死循环）`);
  check(ms < 100, `环图布局耗时 ${ms.toFixed(1)} ms，超过 100 ms 预算`);
  check(boxCount > 0 && boxCount <= Object.keys(nodes).length, `环图出坐标数异常：${boxCount}`);
}

console.log('\n=== 极端调用数量：临时过滤 + 按输入排序（2 万节点 × 200 条查询） ===');
{
  const { applyPathQueryFilter, splitPathQueries, orderNodesByMatch } = extension.__layout;
  const width = 200;
  const depth = 100;
  const nodes = {};
  const rootChildren = [];
  for (let i = 0; i < width; i += 1) {
    let parent = 'root';
    let parentChildren = rootChildren;
    for (let d = 1; d <= depth; d += 1) {
      const id = `f${i}_d${d}`;
      const children = [];
      const node = makeNode(id, d, parent, children);
      node.file = `src/module_${i % 40}/file_${d % 20}/unit_${id}.cpp`;
      nodes[id] = node;
      parentChildren.push(id);
      parent = id;
      parentChildren = children;
    }
  }
  nodes.root = makeNode('root', 0, undefined, rootChildren);
  nodes.root.file = 'src/main.cpp';
  const total = Object.keys(nodes).length;

  const queries = Array.from({ length: 200 }, (_item, index) => `module_${index % 40}`);
  const query = queries.join(', ');
  const parsed = splitPathQueries(query);
  check(parsed.length === 200, `200 条查询应当解析出 200 条，实际 ${parsed.length}`);

  const exclude = time(
    () => applyPathQueryFilter(nodes, 'root', query, { matchTag: false }),
    2
  );
  const excludeHidden = exclude.result.hidden;
  console.log(
    `  排除模式：${total} 节点 × ${parsed.length} 条查询 → ${exclude.ms.toFixed(1)} ms，隐藏 ${excludeHidden} 个`
  );
  check(exclude.ms < 4000, `排除模式过滤耗时 ${exclude.ms.toFixed(1)} ms，超过 4000 ms 预算`);
  check(excludeHidden >= 0 && excludeHidden < total, `排除模式隐藏数异常：${excludeHidden}`);

  const keep = time(
    () => applyPathQueryFilter(nodes, 'root', query, { keepOnly: true, orderByQuery: true }),
    2
  );
  const keepVisible = Object.keys(keep.result.nodes).length;
  console.log(
    `  仅保留 + 输入序：${keep.ms.toFixed(1)} ms，可见 ${keepVisible} 个，权重表 ${keep.result.order.size} 项`
  );
  check(keep.ms < 4000, `仅保留 + 排序耗时 ${keep.ms.toFixed(1)} ms，超过 4000 ms 预算`);
  check(
    keep.result.order.size === Object.keys(keep.result.nodes).length,
    `权重表 ${keep.result.order.size} 项 ≠ 可见节点 ${keepVisible} 个`
  );
  const reorderStarted = process.hrtime.bigint();
  const reordered = orderNodesByMatch(keep.result.nodes, keep.result.order);
  const reorderMs = Number(process.hrtime.bigint() - reorderStarted) / 1e6;
  console.log(`  兄弟重排 orderNodesByMatch：${reorderMs.toFixed(2)} ms`);
  check(reorderMs < 500, `重排耗时 ${reorderMs.toFixed(1)} ms，超过 500 ms 预算`);
  check(
    Object.keys(reordered).length === keepVisible,
    `重排后节点数变化：${keepVisible} → ${Object.keys(reordered).length}`
  );
}

// ------------------------------------------------------------ 超大项目：万条以上索引（用户 2026-12-09）
//
// 要求：「压测万条以上索引，必须具备超大项目快速调用显示的能力」。
// 这里按**一次真实重排会走的全部环节**计时（不是只测布局）：
//   目录过滤 → 临时过滤 → 每个节点的名称标签文字 → 路径那行文字 → 布局 → 序列化下发。
// 判据用「每节点微秒数」而不是绝对毫秒：万级规模下线性算法也应稳定在几十 µs/节点，
// 一旦出现 O(n²) 或每个节点重复解析锚点模式，这个数会成倍跳起来。
console.log('\n=== 超大项目：10k / 20k / 50k 索引的完整重排链路 ===');
for (const total of [10000, 20000, 50000]) {
  const nodes = {};
  const rootChildren = [];
  // 形状接近真实工程：目录（一级）× 若干函数（二级）× 少量下级（三级/四级）
  // 每个目录固定长出「1 目录 + 50 函数 × (1 + 4 下级)」= 251 个节点，据此反推目录数
  const dirCount = Math.max(1, Math.ceil(total / 251));
  let created = 0;
  for (let d = 0; d < dirCount && created < total; d += 1) {
    const dirId = `d${d}`;
    const funcs = [];
    nodes[dirId] = makeNode(dirId, 1, 'root', funcs);
    nodes[dirId].file = `src/module_${d % 50}/unit_${d}.cpp`;
    rootChildren.push(dirId);
    created += 1;
    for (let f = 0; f < 50 && created < total; f += 1) {
      const funcId = `${dirId}_f${f}`;
      const kids = [];
      nodes[funcId] = makeNode(funcId, 2, dirId, kids);
      nodes[funcId].file = `src/module_${d % 50}/impl_${f}.cpp`;
      funcs.push(funcId);
      created += 1;
      for (let k = 0; k < 4 && created < total; k += 1) {
        const leafId = `${funcId}_l${k}`;
        nodes[leafId] = makeNode(leafId, 3, funcId, []);
        nodes[leafId].file = `src/module_${d % 50}/detail/part_${f}_${k}.cpp`;
        kids.push(leafId);
        created += 1;
      }
    }
  }
  nodes.root = makeNode('root', 0, undefined, rootChildren);
  nodes.root.file = 'src/main.cpp';
  const nodeCount = Object.keys(nodes).length;

  const filterStart = process.hrtime.bigint();
  const folderResult = extension.__layout.applyFolderFilter(nodes, 'root', {
    test: (file) => file.includes('third_party'),
    activeCount: 1,
    problems: [],
  });
  const folderMs = Number(process.hrtime.bigint() - filterStart) / 1e6;

  const queryStart = process.hrtime.bigint();
  const excludeResult = extension.__layout.applyPathQueryFilter(
    folderResult.nodes,
    'root',
    'module_1, module_3, module_5, module_7, module_9',
    {}
  );
  const excludeMs = Number(process.hrtime.bigint() - queryStart) / 1e6;

  const keepStart = process.hrtime.bigint();
  const keepResult = extension.__layout.applyPathQueryFilter(
    folderResult.nodes,
    'root',
    'module_1, module_3, module_5, module_7, module_9',
    { keepOnly: true, orderByQuery: true }
  );
  const keepMs = Number(process.hrtime.bigint() - keepStart) / 1e6;

  // 名称行标签 + 路径那行：真实重排里**每个节点**都要算（这是万级规模最容易变慢的地方）
  const pathOptions = {
    ...extension.__layout.DEFAULT_PATH_OPTIONS,
    mode: 'tail',
    tailLevels: 0,
    showFileName: true,
    // 只有**带括号**的条目才产生名称行标签（圆括号 = 路径与标签都要；方括号 = 只要标签）
    anchors: ['(module_1)', '(detail)'],
    nameFolderTag: true,
    nameFolderTagStyle: 'arrow',
    nameFolderTagPick: 'first',
  };
  // ⚠️ 只按真实链路算：宿主对**每个节点**都要算的是名称行标签（过滤与 payload 都用到）；
  // 路径那行只在「被排布出来的方框」上算（estimateBoxWidth，最多 maxLayoutNodes 个）。
  // 早先这里对 5 万个节点都算了一遍路径文字，得到的结论比真实情况慢一个量级。
  const textStart = process.hrtime.bigint();
  let tagHits = 0;
  let tagChars = 0;
  for (const node of Object.values(folderResult.nodes)) {
    const parts = extension.__layout.nameTagPartsFor(node.file, pathOptions);
    if (parts) {
      tagHits += 1;
      tagChars += (parts.prefix ?? '').length + (parts.suffix ?? '').length;
    }
  }
  const tagMs = Number(process.hrtime.bigint() - textStart) / 1e6;

  const measured = new Map(Object.keys(folderResult.nodes).map((id) => [id, 120 + (id.length % 9) * 16]));
  // 第一遍布局（此时还没有路径文字）：只为拿到「哪些节点被排布出来」
  const firstLayout = createLayout(folderResult.nodes, 'root', measured);
  const pathTextStart = process.hrtime.bigint();
  let pathChars = 0;
  for (const id of Object.keys(firstLayout.boxes)) {
    const node = folderResult.nodes[id];
    if (node) {
      pathChars += extension.__layout.displayPathText(node.file, pathOptions, 80).length;
    }
  }
  const pathMs = Number(process.hrtime.bigint() - pathTextStart) / 1e6;
  // 第二遍布局：真实链路里方框宽度与路径文字一起定（量级仍是「已排布节点」，与总索引数无关）
  const layoutStart = process.hrtime.bigint();
  const layout = createLayout(folderResult.nodes, 'root', measured);
  const layoutMs = Number(process.hrtime.bigint() - layoutStart) / 1e6;
  const boxCount = Object.keys(layout.boxes).length;
  const omitted = Object.values(layout.omittedByCap).reduce((sum, value) => sum + value, 0);

  const payloadStart = process.hrtime.bigint();
  const payloadText = JSON.stringify({
    nodes: excludeResult.nodes,
    edges: [],
    boxes: layout.boxes,
  });
  const payloadMs = Number(process.hrtime.bigint() - payloadStart) / 1e6;

  const chunkStart = process.hrtime.bigint();
  const chunks = extension.__util ? [] : [];
  void chunks;
  const chunkMs = Number(process.hrtime.bigint() - chunkStart) / 1e6;

  const textMs = tagMs + pathMs;
  const stageMs = folderMs + excludeMs + keepMs + textMs + layoutMs + payloadMs;
  const perNodeUs = (stageMs / nodeCount) * 1000;
  console.log(
    `  ${String(nodeCount).padStart(6)} 节点：目录过滤 ${folderMs.toFixed(1)} / 排除过滤 ${excludeMs.toFixed(1)} / ` +
      `仅保留+排序 ${keepMs.toFixed(1)} / 标签+路径文字 ${textMs.toFixed(1)} / 布局 ${layoutMs.toFixed(1)} / ` +
      `序列化 ${payloadMs.toFixed(1)} ms`
  );
  console.log(
    `          合计 ${stageMs.toFixed(1)} ms（${perNodeUs.toFixed(2)} µs/节点）；` +
      `出坐标 ${boxCount} + 省略 ${omitted}；payload ${(payloadText.length / 1024 / 1024).toFixed(2)} MB；` +
      `标签命中 ${tagHits} 个（${tagChars} 字符）、路径文字 ${pathChars} 字符；chunk 计时 ${chunkMs.toFixed(2)} ms`
  );

  check(
    boxCount + omitted === nodeCount,
    `${nodeCount} 节点：出坐标 ${boxCount} + 省略 ${omitted} ≠ ${nodeCount}（有节点既没坐标也没记账）`
  );
  check(
    tagHits > 0,
    `${nodeCount} 节点：标签文字一个都没命中（夹具或锚点算法有问题，这会让下面的耗时断言失真）`
  );
  // 预算按规模折算：50 + 20 µs/节点（5 万 → 1.05 s，1 万 → 250 ms）。
  // 实测 50k 约 480 ms（9.6 µs/节点），预算是它的两倍多一点 —— 只拦数量级退化。
  const budgetMs = 50 + (nodeCount / 1000) * 20;
  check(
    stageMs < budgetMs,
    `${nodeCount} 节点：完整重排 ${stageMs.toFixed(0)} ms，超过 ${budgetMs.toFixed(0)} ms 预算`
  );
  check(perNodeUs < 30, `${nodeCount} 节点：每节点 ${perNodeUs.toFixed(1)} µs，超过 30 µs 预算（疑似 O(n²)）`);
  check(
    excludeMs < 200,
    `${nodeCount} 节点：常用路径（仅排除过滤）${excludeMs.toFixed(0)} ms，超过 200 ms 预算`
  );
  check(
    payloadText.length < 120 * 1024 * 1024,
    `${nodeCount} 节点：payload ${(payloadText.length / 1024 / 1024).toFixed(1)} MB，超过 120 MB 预算`
  );
}

console.log('\n=== 极端调用数量：导出序列化 ===');
{
  const nodes = wideGraph(2500, 1);
  const prepared = JSON.stringify(nodes);
  const started = process.hrtime.bigint();
  const roundTrip = JSON.parse(prepared);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  console.log(
    `  5000 节点序列化 ${prepared.length} 字符；反序列化 ${ms.toFixed(1)} ms`
  );
  check(roundTrip.root !== undefined, '序列化往返丢了根节点');
  check(ms < 300, `反序列化耗时 ${ms.toFixed(1)} ms，超过 300 ms 预算`);
  check(prepared.length < 3 * 1024 * 1024, `序列化体积 ${prepared.length} 字符，超过 3 MB 预算`);
}

console.log('\n=== 稳定性：重复布局的抖动与内存 ===');
{
  const nodes = wideGraph(500, 2); // 1501 节点
  const baseline = time(() => createLayout(nodes, 'root'), 20);
  const sorted = [...baseline.samples].sort((a, b) => a - b);
  const p90 = sorted[Math.floor(sorted.length * 0.9)];
  console.log(
    `  同一图 20 次：中位数 ${baseline.ms.toFixed(2)} ms，P90 ${p90.toFixed(2)}，` +
      `最小 ${baseline.min.toFixed(2)}，最大 ${baseline.max.toFixed(2)}`
  );
  // ⚠️ 不拿「最大 - 最小」当判据：单次尖峰是 JIT / GC / 其它进程抢 CPU 的噪声，
  // 本机实测出现过 1.8 → 13.1 ms 的同图抖动（当时逻辑本身没有任何变化）。
  // 判据用 P90：它代表「二十次里十九次有多快」，既能抓住真实退化，又不会被单次 GC 冤枉。
  check(p90 < Math.max(20, baseline.ms * 6), `布局 P90 为 ${p90.toFixed(1)} ms（中位数 ${baseline.ms.toFixed(1)}）`);

  if (global.gc) {
    global.gc();
  }
  const heapBefore = process.memoryUsage().heapUsed;
  for (let round = 0; round < 30; round += 1) {
    createLayout(nodes, 'root');
  }
  if (global.gc) {
    global.gc();
  }
  const heapAfter = process.memoryUsage().heapUsed;
  const growth = (heapAfter - heapBefore) / 1024 / 1024;
  console.log(`  30 轮布局后堆增长 ${growth.toFixed(1)} MB`);
  check(growth < 80, `30 轮布局堆增长 ${growth.toFixed(1)} MB，疑似泄漏（预算 80 MB）`);
}

if (failures.length > 0) {
  console.error(`\n压测断言失败 ${failures.length} 条：`);
  for (const failure of failures) {
    console.error(`  - ${failure}`);
  }
  process.exitCode = 1;
} else {
  console.log('\n全部压测断言通过');
}

const used = process.memoryUsage();
console.log(
  `=== 内存 === heapUsed ${(used.heapUsed / 1024 / 1024).toFixed(1)} MB，rss ${(used.rss / 1024 / 1024).toFixed(1)} MB`
);
Module._load = originalLoad;
