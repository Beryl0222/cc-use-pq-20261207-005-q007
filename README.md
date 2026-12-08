# 珠宝材质声明核对台

鉴定材料审校员可以把商品文案和鉴定结论放在一起核对。程序识别声明指向的部件、材质、处理方式、产地、颜色及计量值，分别列出支持、冲突、证据不足和仅为引述或存疑的内容。每条结论附带商品文字和鉴定文字中的原始位置，供编辑查看证据。这套工具处理本地文本。遇到无法绑定部件、不明确的俗称、没有注明量差的约数或鉴定结论内部冲突时，编辑需要进一步核实。

## 运行

使用 Node.js 22 和同目录锁定的 TypeScript 依赖。`npm run build` 编译，`npm test` 跑业务测试，`npm run acceptance` 核对项目自带的合成材料。在编译输出目录通过 `node dist/src/cli.js` 使用工作台。调用时提供 `--dictionary` 词表、`--input` 待核对件。可通过 `--output` 指定普通文件，程序完整写出后才替换原报告。省略该参数时输出到终端。

| 操作 | 用途 |
| --- | --- |
| `audit` | 核对鉴定文字与商品原文，输出批次摘要、逐件报告和无法受理的输入行 |
| `explain` | 用 `--case` 导出同一原件及可核对的证据，可加 `--claim` 聚焦单条声明 |
| `queue` | 按冲突、未取得证据和文字问题列出人工复核项，可传 `--limit` |
| `search` | 用 `--query` 搜索原文片段，可按 `--case` 及 `--side` 缩小范围 |
| `coverage` | 查看词表重义、长短词覆盖和有属性标签但无法识别的文字 |
| `regression` | 使用 `--previous` 的旧词表和当前词表处理同一份原文，比较声明、证据与裁定变化 |
| `evaluate` | 用 `--labels` 指定人工判读文件，按原文位置、部件和模式计数，并独立核对结论 |
| `review` | 用 `--reviews` 提交人工复核文件，得到绑定该次机器报告的决定 |
| `netweight` | 可重复办理的净重核对：识别总重/净重/附件与计入关系，在共享公差的约束下推导净重包络、证据路径、同口径冲突和缺失测量关系；可用 `--measurements` 补录一条附件或裸石量测，输出结论的可复查变化 |

## 输入和位置

词表为含 `revision` 和 `entries` 的 UTF-8 JSON。条目含 `kind`、`code` 和 `aliases`，材质可用 `parent` 指定上位材质。`part` 类中 `item` 是整件。`fixtures/dictionary.json` 用的是简化的合成业务词表，适合了解字段及回放流程。

待核对件为 UTF-8 JSONL，每行含 `caseId`、`listing`、`certificate`、`listingVersion` 和 `certificateVersion`。不同件使用独立编号。相同编号在同一份材料中重复出现时，核对输出把每条重复输入列为错误。每个声明的 `start` 和 `end` 是原文 UTF-16 半开区间，可直接用 JavaScript 的字符串切片核对。符号统一、繁简归并和兼容字符展开都保留原文坐标。文件 `fixtures/cases.jsonl` 提供可独立办理的合成样本。

人工判读按件保存 `caseId`、`listingVersion`、`certificateVersion` 和 `labels`。每条标签含 `feature`、`mode`、`start`、`end`、`part` 和 `outcome`。复核文件每行含 `caseId`、`reportDigest`、`reviewer`、`changes`，每个决定用 `claimId` 指向商品声明，提供 `outcome`、`reason` 和证书声明编号数组 `evidence`。报告指纹以 `reportDigest(report)` 计算。人工决定另行出具，原机器核对可按原文和词表版本重现。

## 判读约定

正文用明确部件词或整件默认范围表达。逗号内的连续说明可以沿用前一处部件，句子和段落结束时重新判定。直接引用、类比和不确定陈述单独保留。词表允许一个别名具有多个已登记义项。核对时使用实际部件和对应属性，材质下位术语可支持上位声明。重量统一为毫克，尺寸统一为微米，明确给出的区间与量差保留上下限和开闭边界。相互排斥的已确认结果会进入冲突或待复核。材质或产地互斥判断只在同一部件内成立，证书没有提到的处理方式归为证据不足。

检索把中文相邻字组和登记过的术语共同用于候选排序，返回原文字段和坐标。检索命中的文字可帮助编辑定位，一旦进入核对仍须符合认定部件、属性和陈述状态的规则。词表替换会重跑同一组输入，人工复核通过报告指纹绑定明确版本。

## 净重核对（`netweight`）

出售页写“主石净重不少于 4 克”，鉴定报告给“项链整体重 6 至 7 克，含 1.4 至 1.6 克的镶座、0.5 克挂绳”时，普通声明比对只看同部件同属性，无法处理“总重减附件”的分解。`netweight` 把重量文字建成带测量关系的记录，回答承诺是否受可用测量关系支持。

```bash
npm run build
node dist/src/cli.js netweight --dictionary fixtures/dictionary.json \
  --input fixtures/netweight-cases.jsonl
# 审阅人补录一条新的附件或裸石量测后重跑（--output 所在目录须已存在）：
node dist/src/cli.js netweight --dictionary fixtures/dictionary.json \
  --input fixtures/netweight-cases.jsonl \
  --measurements fixtures/weight-measurements.jsonl \
  --case pq-20261207-005 --output netweight-pq005.json
```

输入仍使用前面定义的 JSONL 待核对件（`caseId`、`listing`、`certificate` 与两个版本字段）。自带合成材料 `fixtures/netweight-cases.jsonl` 是工单 `pq-20261207-005-007` 的三件样本，`fixtures/weight-measurements.jsonl` 是配套补测，`npm run acceptance` 会断言三件的裁定与补测变化。

### 识别与出处

- 每条重量记录保留数量短语和对象词的原文坐标（`span`/`clause`，可直接用原文字符串切片核对）、毫克区间与开闭边界、单位换算（克/毫克/千克/克拉，精确到整数毫克）。
- 记录按角色分为 `gross`（整体/总重/总质量）、`net`（主石/裸石净重）、`attachment`（镶座、配石、挂绳等附件分项）、`composite`（“主石与镶座一同称量”这类组合对象）。
- “整体重 X，含 A、B”中的附件分量通过同句包含关系挂到整体记录（`inclusionOf`），整体对象组成据此明确为各物理部件的可加和；没有包含清单的“项链整体”按主石+镶座+挂绳的默认组成标记为 `assumed`。
- 记录保留称量出处：`session`（W1、记录 A 等标签）、`condition`（“镶座已取下，单独称量”“复核称量”等条件原文）和 `sameWeighing`（`explicit-same`/`explicit-different`/`not-stated`）。同一份报告不等于同一次称量；未注明时不替材料断定。
- 同一附件公差在两条文字记录里被引用为同一个测量时（如“公差引用记录 W3，与 W3 为同一镶座测量”），两条记录带相同 `refKey`，求解前合并为一个约束、一个物理变量；共享测量的区间互斥会记为 `shared-ref-mismatch`。

### 推导规则

- 物理部件各只有一个变量（`main`/`accent`/`mount`/`cord`）。每条记录是“若干部件质量之和落在某区间”的约束；跨报告、同单位但测量对象或是否带附件不一致的数字，不会被当成可直接相减的同口径量。
- 证据路径（`paths`）只在对象表达式存在可加包含关系时做减法/加法，路径内每条记录只使用一次，共享引用已合并；混合明确不同条件称量的路径标 `crossCondition`，使用冲突组记录的路径标 `conflictedGroupIds`。
- 全部可共同成立的量值用精确有理数两阶段单纯形求目标对象的联合包络（`envelope`，毫克，含端点开闭），因此多条路径交汇时以联合可行域为准——例如 `主石+配石 [5.2,5.6] − 配石 [0.6,0.8]` 得 `[4.4,5.0]`，`主石+镶座 [5.4,5.8] − 同一镶座 [1.4,1.6]` 得 `[3.8,4.4]`，两组约束共享主石变量且同时成立时，主石净重被钉在 `4.4` 克，而不是把两条路径的公差当成独立自由量。
- 同口径组（对象表达式完全相同的记录）区间不相交时标记 `conflict` 并隔离该组记录，不参与主推导；报告逐条给出受影响承诺与各候选路径的相反裁定。冲突只波及依赖该组的承诺，没有测量关系的其他承诺仍是 `unresolved`，不会被 unrelated 声明拖成冲突。

### 裁定与能证明的部分

每条商品页重量承诺给出一种 `verdict`：

| 裁定 | 含义 |
| --- | --- |
| `supported` | 联合包络完全落在承诺区间内（含边界开闭），理由与全部路径出处可复查 |
| `contradicted` | 联合包络与承诺不相交，现有可共同成立量值排除承诺 |
| `partial` | 承诺不能被全部满足，但证据能证明更弱的确定界限；`proven` 给出该界限（如 005 只能证明净重不少于 3.9 克，差承诺 4 克的最差端点 0.1 克） |
| `unresolved` | 缺少建立分解所需的测量关系，`missing` 列出缺的是哪项（如“配石直接称量”） |
| `conflicted` | 承诺的可用推导依赖同口径冲突组，候选路径给出相反结果，需人工裁定，不能择一 |
| `skipped` | 引用、不确定陈述或无明确公差的约数（如“约 6 克”），原文与问题保留但不进入裁定 |

报告顶层 `decision` 在出现 `contradicted` 时为 `mismatch`，存在 `partial`/`unresolved`/`conflicted` 或提取问题时为 `review`，全部可核对承诺 `supported` 且无问题时为 `consistent`。每个件的 `reportDigest` 对规范化报告取 sha256，同输入重复办理结果逐字节一致（批次 JSON 不含时间戳）。

### 补测与变化复查

`--measurements` 指向 UTF-8 JSONL，每行一条审阅人补录的量测，字段为 `caseId`、`id`（件内唯一）、`object`（`main`/`accent`/`mount`/`cord`、`main+mount`、`whole` 或中文称呼）或 `parts`、量值三选一（`value` 单值、`range:[lo,hi]` 闭区间、`operator` 为 `gte/lte/gt/lt` 加 `value` 边界），可选 `unit`（默认克，接受 mg/毫克/kg/克拉）、`session`、`condition`、`note`。补测作为 `supplement` 记录进入同一约束系统；批次输出同时给出 `cases`（补测后的报告，每条变化承诺带 `change`）与 `deltas`（`before`/`after` 裁定与包络、新增记录 id、说明）。例如 005 补入裸主石 `[4.0,4.2]` 克后，`partial → supported`，包络变为 `[4.0,4.2]`；007 补入裸主石 `[4.2,4.3]` 克后，依赖冲突组的 `conflicted → supported`，而配石承诺仍为 `unresolved`、A/D 同口径冲突仍保留在组清单中——审阅人可以直接看到是哪一条新增量测改变了哪条结论。补测文件的坏行按行号报错，不产生部分报告。

