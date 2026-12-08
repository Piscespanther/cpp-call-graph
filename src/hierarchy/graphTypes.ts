/**
 * 图与会话的共享类型（放在单独文件里，避免 graphLayout 与 session 互相 import 成环）。
 */

/** 调用关系方向。 */
export type CallDirection = 'callers' | 'callees';

/** 视图里的一条关系轴。 */
export type Direction = CallDirection;

export type SessionKind = 'call';

export function kindOf(_direction: Direction): SessionKind {
  return 'call';
}

export function isCallDirection(direction: Direction): direction is CallDirection {
  return direction === 'callers' || direction === 'callees';
}

/** 箭头是否指向右（时间顺序：调用者 → 被调用者）。 */
export function flowsRight(direction: Direction): boolean {
  return direction === 'callees';
}

/** 是否由根指向外（调用关系是，被调用关系反过来）。 */
export function isOutgoing(direction: Direction): boolean {
  return direction === 'callees';
}

export const DIRECTION_LABEL: Record<Direction, string> = {
  callers: '被调用关系',
  callees: '调用关系',
};

export const DIRECTION_SHORT: Record<Direction, string> = {
  callers: '被调用',
  callees: '调用',
};

export interface CallSite {
  file: string;
  line: number;
  /** 发生调用/引用的那一行源码（去首尾空白，过长会截断）。 */
  text: string;
}

/**
 * 节点类型：尽量覆盖 vscode.SymbolKind 的全部取值，
 * 这样只要语言服务能给出调用层级，枚举/结构体/成员等也能显示（不再只有函数）。
 *   function / method / constructor / operator —— 函数族
 *   enum / enumMember —— 枚举族
 *   class / interface / struct / typeParameter —— 类型族
 *   variable / field / property / constant —— 变量族
 *   namespace / module / package —— 命名空间族
 *   other —— 兜底
 */
export type NodeKind =
  | 'function'
  | 'method'
  | 'constructor'
  | 'operator'
  | 'enum'
  | 'enumMember'
  | 'class'
  | 'interface'
  | 'struct'
  | 'typeParameter'
  | 'variable'
  | 'field'
  | 'property'
  | 'constant'
  | 'namespace'
  | 'module'
  | 'package'
  | 'other';

export interface GraphNode {
  id: string;
  name: string;
  /** 函数签名 / 宏定义体等补充信息。 */
  detail?: string;
  /** 展开时按 `maxChildrenPerNode` 省略掉的条数（>0 时在悬停提示里说明）。 */
  omitted?: number;
  /**
   * `omitted` 中**因节点总数上限**（`cppCallGraph.maxLayoutNodes`）未显示的那部分。
   *
   * 由 `graphView` 在下发前从布局结果的 `omittedByCap` 合并进来；webview 用
   * `omitted - omittedByNodeCap` 得到「受 maxChildrenPerNode 限制」的那部分，从而在悬停里
   * 把两种原因分开写清 —— 只说「另有 N 条未显示」用户无法判断该调哪个设置。
   */
  omittedByNodeCap?: number;
  /**
   * 名称行标签的两段文字（设置 `cppCallGraph.nameFolderTag`）。
   *
   * `arrow` 摆法只用 `nameTagPrefix`（形如 `[core] → `）；三种后置摆法只用 `nameTagSuffix`
   * （` (core)` / ` [core]` / ` · core`）。两者都由宿主用 `nameTagPartsFor()` 算好，
   * webview 只负责渲染 —— 格式只有一处定义，估宽与实际渲染因此不可能分叉。
   */
  nameTagPrefix?: string;
  nameTagSuffix?: string;
  file: string;
  line: number;
  /** 关系发生点：谁在第几行引用了/调用了谁。 */
  callSite?: CallSite;
  /**
   * 这一层关系里，**同一个调用者/被调用者**一共出现了几次（用户 2026-12-08 要求）。
   *
   * 典型场景：同一个函数体内调用了目标函数三次 —— 图里仍然只有一个方框，
   * 但名称后面会显示 `×3`，悬停能列出那三处的行号（`callSiteLines`）。
   * 缺省（1 或未定义）时不显示角标。
   */
  callSiteCount?: number;
  /**
   * 各次调用/引用发生的行号（1 基，最多保留 `CALL_SITE_LINES_CAP` 条）。
   *
   * 只放行号而不是整行原文：悬停里「12、34、56 行」已经够定位，
   * 而原文在大图里会让 payload 体积成倍增长。
   */
  callSiteLines?: number[];
  direction: Direction;
  /** 相对根节点的层数，0 为根。 */
  depth: number;
  isCycle: boolean;
  children: string[];
  parent?: string;
  /** 子节点是否已加载（点击 + 之后才加载）。 */
  loaded: boolean;
  kind: NodeKind;
}

export interface GraphEdge {
  id: string;
  /** 箭头起点（靠近根或时间较早的一侧）。 */
  from: string;
  /** 箭头指向。 */
  to: string;
  depth: number;
}

export interface LayoutBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GraphLayout {
  boxes: Record<string, LayoutBox>;
  width: number;
  height: number;
  minX: number;
  minY: number;
  /**
   * 因为超出**节点总数上限**而未排布的节点数，按「最近的已排布祖先」归类。
   *
   * 这样省略标记能落在**看得见的方框**上：被丢弃的节点自己不会有方框，若把计数记在它头上，
   * 用户什么都看不到（0.22 首版就是这样，用户反馈「到上限后再展开没反应、也没有省略标记」）。
   */
  omittedByCap: Record<string, number>;
}

/** 全部合法的节点类型，供运行时校验（历史数据的归一化用）。 */
export const KNOWN_NODE_KINDS = [
  'function',
  'method',
  'constructor',
  'operator',
  'enum',
  'enumMember',
  'class',
  'interface',
  'struct',
  'typeParameter',
  'variable',
  'field',
  'property',
  'constant',
  'namespace',
  'module',
  'package',
  'other',
] as const;

/** vscode.SymbolKind 的数值含义（写全，便于对照）。 */
export const SYMBOL_KIND_NAME: Record<number, string> = {
  0: 'File',
  1: 'Module',
  2: 'Namespace',
  3: 'Package',
  4: 'Class',
  5: 'Method',
  6: 'Property',
  7: 'Field',
  8: 'Constructor',
  9: 'Enum',
  10: 'Interface',
  11: 'Function',
  12: 'Variable',
  13: 'Constant',
  14: 'String',
  15: 'Number',
  16: 'Boolean',
  17: 'Array',
  18: 'Object',
  19: 'Key',
  20: 'Null',
  21: 'EnumMember',
  22: 'Struct',
  23: 'Event',
  24: 'Operator',
  25: 'TypeParameter',
};

/** 把语言服务给出的 SymbolKind 数值映射到节点类型（覆盖全部取值）。 */
export function symbolKindToNodeKind(kind: number): NodeKind {
  switch (kind) {
    case 5: // Method
      return 'method';
    case 8: // Constructor
      return 'constructor';
    case 24: // Operator
      return 'operator';
    case 11: // Function
    case 23: // Event
      return 'function';
    case 9: // Enum
      return 'enum';
    case 21: // EnumMember
      return 'enumMember';
    case 4: // Class
      return 'class';
    case 10: // Interface
      return 'interface';
    case 22: // Struct
      return 'struct';
    case 25: // TypeParameter
      return 'typeParameter';
    case 12: // Variable
      return 'variable';
    case 7: // Field
      return 'field';
    case 6: // Property
    case 19: // Key
      return 'property';
    case 13: // Constant
      return 'constant';
    case 2: // Namespace
      return 'namespace';
    case 1: // Module
      return 'module';
    case 3: // Package
      return 'package';
    default:
      // 0 File / 14 String / 15 Number / 16 Boolean / 17 Array / 18 Object / 20 Null
      return 'other';
  }
}
