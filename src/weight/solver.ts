/**
 * 小规模精确线性规划（有理数单纯形，Bland 规则）。
 *
 * 净重核对的约束全部是“若干物理部件质量之和落在某区间”，变量数不超过部件数
 * （主石/配石/镶座/挂绳），约束数为每条量测上下界各一行。这里用 BigInt 有理数
 * 做两阶段单纯形，避免浮点端点把 3900/4000 这类裁定边界算偏。
 *
 * 约定：最大化 c·x，约束为 coeff·x <= rhs（rhs 可为负），所有变量非负。
 */

export class Rat {
  readonly n: bigint;
  readonly d: bigint;

  constructor(numerator: bigint | number, denominator: bigint | number = 1) {
    let n = typeof numerator === 'bigint' ? numerator : BigInt(Math.trunc(numerator));
    let d = typeof denominator === 'bigint' ? denominator : BigInt(Math.trunc(denominator));
    if (d === 0n) {
      throw new Error('有理数分母为零');
    }
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = ratGcd(n < 0n ? -n : n, d);
    this.n = n / g;
    this.d = d / g;
  }

  static zero(): Rat {
    return new Rat(0n, 1n);
  }

  static one(): Rat {
    return new Rat(1n, 1n);
  }

  static integer(value: number): Rat {
    if (!Number.isSafeInteger(value)) {
      throw new Error('单纯形只接受整数端点构造');
    }
    return new Rat(BigInt(value), 1n);
  }

  add(other: Rat): Rat {
    return new Rat(this.n * other.d + other.n * this.d, this.d * other.d);
  }

  sub(other: Rat): Rat {
    return new Rat(this.n * other.d - other.n * this.d, this.d * other.d);
  }

  mul(other: Rat): Rat {
    return new Rat(this.n * other.n, this.d * other.d);
  }

  div(other: Rat): Rat {
    if (other.n === 0n) {
      throw new Error('有理数除以零');
    }
    return new Rat(this.n * other.d, this.d * other.n);
  }

  neg(): Rat {
    return new Rat(-this.n, this.d);
  }

  cmp(other: Rat): number {
    const left = this.n * other.d;
    const right = other.n * this.d;
    return left < right ? -1 : left > right ? 1 : 0;
  }

  isZero(): boolean {
    return this.n === 0n;
  }

  isNegative(): boolean {
    return this.n < 0n;
  }

  toNumber(): number {
    return Number(this.n) / Number(this.d);
  }
}

function ratGcd(a: bigint, b: bigint): bigint {
  let x = a;
  let y = b;
  while (y !== 0n) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x === 0n ? 1n : x;
}

export interface RatRow {
  coeff: Rat[];
  rhs: Rat;
}

export type SimplexOutcome =
  | { status: 'optimal'; value: Rat }
  | { status: 'unbounded' }
  | { status: 'infeasible' };

interface Tableau {
  rows: Rat[][];
  basic: number[];
  varCount: number;
  rhsCol: number;
  artificialStart: number;
}

function buildTableau(varCount: number, rows: RatRow[]): Tableau {
  const m = rows.length;
  const negativeRows: number[] = [];
  rows.forEach((row, i) => {
    if (row.rhs.isNegative()) {
      negativeRows.push(i);
    }
  });
  const slackStart = varCount;
  const artificialStart = varCount + m;
  const colCount = artificialStart + negativeRows.length + 1; // 末列为 RHS
  const rhsCol = colCount - 1;
  const table: Rat[][] = Array.from({ length: m + 1 }, () =>
    Array.from({ length: colCount }, () => Rat.zero()));
  const basic: number[] = new Array<number>(m);
  let artIndex = 0;
  for (let i = 0; i < m; i += 1) {
    const row = table[i];
    const source = rows[i];
    for (let j = 0; j < varCount; j += 1) {
      row[j] = source.coeff[j] ?? Rat.zero();
    }
    row[slackStart + i] = Rat.one();
    row[rhsCol] = source.rhs;
    if (source.rhs.isNegative()) {
      // 整行反号使 RHS 非负，随后加入以 +1 进入的人工变量作为初始基。
      for (let j = 0; j <= rhsCol; j += 1) {
        row[j] = row[j].neg();
      }
      row[artificialStart + artIndex] = Rat.one();
      basic[i] = artificialStart + artIndex;
      artIndex += 1;
    } else {
      basic[i] = slackStart + i;
    }
  }
  return { rows: table, basic, varCount, rhsCol, artificialStart };
}

function pivot(table: Tableau, pivotRow: number, pivotCol: number): void {
  const { rows } = table;
  const pivotValue = rows[pivotRow][pivotCol];
  if (pivotValue.isZero()) {
    throw new Error('单纯形 pivot 元素为零');
  }
  // 原地变换，保持调用方持有的行引用有效。
  for (let j = 0; j < rows[pivotRow].length; j += 1) {
    rows[pivotRow][j] = rows[pivotRow][j].div(pivotValue);
  }
  for (let i = 0; i < rows.length; i += 1) {
    if (i === pivotRow) {
      continue;
    }
    const factor = rows[i][pivotCol];
    if (factor.isZero()) {
      continue;
    }
    for (let j = 0; j < rows[i].length; j += 1) {
      rows[i][j] = rows[i][j].sub(factor.mul(rows[pivotRow][j]));
    }
  }
  table.basic[pivotRow] = pivotCol;
}

/**
 * 运行单纯形主循环。objectiveRow 为目标行行号（约定：行内系数 = -c，RHS 为当前目标值）。
 * allowedEntering 限制可进入列（阶段二排除人工列）。
 */
function runSimplex(table: Tableau, objectiveRow: number, allowed: (col: number) => boolean):
  { outcome: 'optimal' | 'unbounded' } {
  const { rows, basic, rhsCol } = table;
  const colCount = rhsCol; // 变量列数（不含 RHS）
  for (;;) {
    let entering = -1;
    for (let j = 0; j < colCount; j += 1) {
      if (allowed(j) && rows[objectiveRow][j].isNegative()) {
        entering = j; // Bland：取最小下标
        break;
      }
    }
    if (entering === -1) {
      return { outcome: 'optimal' };
    }
    let leaving = -1;
    let ratio: Rat | undefined;
    for (let i = 0; i < basic.length; i += 1) {
      const coefficient = rows[i][entering];
      if (coefficient.cmp(Rat.zero()) <= 0) {
        continue;
      }
      const candidate = rows[i][rhsCol].div(coefficient);
      if (ratio === undefined || candidate.cmp(ratio) < 0 ||
        (candidate.cmp(ratio) === 0 && i < leaving)) {
        ratio = candidate;
        leaving = i;
      }
    }
    if (leaving === -1) {
      return { outcome: 'unbounded' };
    }
    pivot(table, leaving, entering);
  }
}

function zeroBasicColumns(table: Tableau, objectiveRow: number): void {
  const { rows, basic } = table;
  for (let i = 0; i < basic.length; i += 1) {
    const col = basic[i];
    const factor = rows[objectiveRow][col];
    if (!factor.isZero()) {
      for (let j = 0; j < rows[objectiveRow].length; j += 1) {
        rows[objectiveRow][j] = rows[objectiveRow][j].sub(factor.mul(rows[i][j]));
      }
    }
  }
}

/**
 * 阶段一结束后，若仍有人工变量留在基中（退化、值为 0），用该行任一非人工列
 * 把它换出；若该行在所有真实/松弛列上系数均为零，则该行是冗余约束，丢弃。
 * 随后删除全部人工列，得到只含原始变量与松弛变量的紧凑单纯形表。
 */
function removeArtificials(table: Tableau): Tableau {
  const { rows, basic, artificialStart, rhsCol } = table;
  const keptRows: number[] = [];
  const keptBasic: number[] = [];
  for (let i = 0; i < basic.length; i += 1) {
    if (basic[i] >= artificialStart) {
      let pivotCol = -1;
      for (let j = 0; j < artificialStart; j += 1) {
        if (!rows[i][j].isZero()) {
          pivotCol = j;
          break;
        }
      }
      if (pivotCol === -1) {
        // 冗余行（人工变量为 0 且其余系数全 0）：丢弃该约束行。
        continue;
      }
      pivot(table, i, pivotCol);
    }
    keptRows.push(i);
    keptBasic.push(basic[i]);
  }
  const newRhsCol = artificialStart;
  const compactRows: Rat[][] = [];
  for (const i of keptRows) {
    compactRows.push([...rows[i].slice(0, artificialStart), rows[i][rhsCol]]);
  }
  // 目标行一并压缩（阶段二会整体重写）。
  const objectiveIndex = rows.length - 1;
  compactRows.push([...rows[objectiveIndex].slice(0, artificialStart), rows[objectiveIndex][rhsCol]]);
  return {
    rows: compactRows,
    basic: keptBasic,
    varCount: table.varCount,
    rhsCol: newRhsCol,
    artificialStart: artificialStart // 紧凑表中不再有人工列，边界即列数
  };
}

/** 两阶段单纯形求 max c·x；系统不可行返回 infeasible，目标无界返回 unbounded。 */
export function simplexMax(varCount: number, rows: RatRow[], objective: Rat[]): SimplexOutcome {
  if (varCount <= 0) {
    return { status: 'infeasible' };
  }
  if (rows.length === 0) {
    // 只有变量非负约束：目标系数存在正时无界，否则最优在原点。
    if (objective.some((coefficient) => coefficient.cmp(Rat.zero()) > 0)) {
      return { status: 'unbounded' };
    }
    return { status: 'optimal', value: Rat.zero() };
  }
  let table = buildTableau(varCount, rows);
  const objectiveRowIndex = table.rows.length - 1;
  const objectiveRow = table.rows[objectiveRowIndex];

  // 阶段一：最大化 -Σ 人工变量，即目标系数在人工列上为 -1（行内写成 +1）。
  for (let j = table.artificialStart; j < table.rhsCol; j += 1) {
    objectiveRow[j] = Rat.one();
  }
  objectiveRow[table.rhsCol] = Rat.zero();
  zeroBasicColumns(table, objectiveRowIndex);
  const phase1 = runSimplex(table, objectiveRowIndex, () => true);
  if (phase1.outcome === 'unbounded') {
    // 阶段一目标以 0 为上界，理论上不会无界；保守按不可行处理。
    return { status: 'infeasible' };
  }
  if (objectiveRow[table.rhsCol].isNegative()) {
    return { status: 'infeasible' };
  }

  // 换出退化的基内人工变量并删除人工列。
  table = removeArtificials(table);
  const phase2ObjectiveIndex = table.rows.length - 1;
  const phase2Objective = table.rows[phase2ObjectiveIndex];

  // 阶段二：写入原目标 c（行系数 -c），重新消去基列。
  for (let j = 0; j < table.rhsCol; j += 1) {
    phase2Objective[j] = j < varCount ? (objective[j] ?? Rat.zero()).neg() : Rat.zero();
  }
  phase2Objective[table.rhsCol] = Rat.zero();
  zeroBasicColumns(table, phase2ObjectiveIndex);
  const phase2 = runSimplex(table, phase2ObjectiveIndex, () => true);
  if (phase2.outcome === 'unbounded') {
    return { status: 'unbounded' };
  }
  return { status: 'optimal', value: phase2Objective[table.rhsCol] };
}

/** 仅判断不等式系统是否存在非负解（阶段一即可）。 */
export function feasible(rows: RatRow[], varCount: number): boolean {
  if (rows.length === 0) {
    return true;
  }
  const table = buildTableau(varCount, rows);
  const objectiveRowIndex = table.rows.length - 1;
  const objectiveRow = table.rows[objectiveRowIndex];
  for (let j = table.artificialStart; j < table.rhsCol; j += 1) {
    objectiveRow[j] = Rat.one();
  }
  zeroBasicColumns(table, objectiveRowIndex);
  const phase1 = runSimplex(table, objectiveRowIndex, () => true);
  if (phase1.outcome === 'unbounded') {
    return false;
  }
  return !objectiveRow[table.rhsCol].isNegative();
}
