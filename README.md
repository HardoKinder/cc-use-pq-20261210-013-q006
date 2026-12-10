# 教学工具路演证据流核验台

教研活动的主持、演示人员和独立观察席使用离线工作台复核演示片段。所有示例均为合成活动。工作台保存能追及原始字节的内部档案，另提供公开片段清单。

## 协议

输入为 UTF-8，以 LF 或 CRLF 分行，空行完结一条记录。每条包含唯一 event 和 id，id 标识会话，多个 data 行拼成一个 JSON 对象。冒号起始行是注释。坏记录恢复到下一个空行。原件位置用半开字节区间，支持任意读块大小。

来源清单 sources 含唯一 id 与本地相对 path。活动目录有 show、rooms 和 seats，席位含 id、room、role。主持席 moderator 开闭和登记答辩，演示席 operator 登记操作与片段，观察席 observer 独立出具核查。

- 公共事件属性为 sequence、minute、received 和 seat。open 含 team、room。step 含 tool、result（done 或 error）、note。answer 含 topic、text。clip 含 clip、半开范围 start 和 end、access（public 或 internal）。close 的 outcome 为 complete 或 abandoned。
- 独立观察文件的 checks 包含 id、session、clip、seat、seen、观察范围和 verdict（confirmed 或 obscured）。有效观察覆盖整个片段。会话需要有效闭幕与成功操作，观察证据有冲突时暂停放行。
- 发布接收文件格式为 show-receipts/1，含 show、签发摘要 report、distributor 和 copies。每项有 session、clip、begin、end、received、disposition（ready 或 declined）。签发之前的来单与未批准的片段单独登记。

## 使用

使用 Node.js 22 和锁定依赖构建。npm run desk -- --help 可查看入口。preview、issue 按收件截止时间计算结论。verify 用原始输入复算。evidence 面向工作人员复核原字节，public 只列出准许发布的片段。changes 比较两个期次。reconcile 和 verify-reconciliation 对签发范围及实际交付接收记录进行复核。observer-intake 与 observer-ledger 处理观察席收件流，verify-observer-ledger 复算原件账。

npm test 执行全部测试。npm run acceptance 验收早晚两期、逐字节解析、独立观察、原件核对和历史档复算。

## 排映、现场回单和异常处理

schedule 读取 show-programme/1 计划。该计划指定 show、report、edition、slots 和 requests。场次包含 id、room、begin、end、capacity。申请包含 id、session、clip、audience、priority、submitted 和依先后排列的 preference 场次编号。已批准片段按优先级及收件时点安排，按实用时长和场地冲突检查。一段片只能在一期计划中安排一次。verify-schedule 可复算已签发的安排，compare-schedules 帮助查变动。

venue 对照已签发安排核对 show-venue/1 格式的真实放映复核。填写 programme 摘要、show、具备房间资格的 seats 和 observations。观察行记载 id、seat、request、room、from、to、recorded、audience 和 result。结果为 played、interrupted 或 cancelled。有争议的记录与未经授权的来源分别显示。verify-venue 用原始材料复核已经签发的核对单。

triage 汇总已签发的异常。followup 对比不同期次。audit-intake 复查某个来件原始半开字节区间里与异常相交的确切记录，可能损坏的原文以 Base64 回传。recover 可对原始问题提供另行签认的补证、豁免和重新打开。show-repairs/1 修复日志需绑定原报告摘要和实际问题内容，记录 desks 和 tickets。问题不因其他报告中存在相似条目而被关闭。

## 观察席收件流

observer-intake 读取连续的观察收件流。摘要 show-observers/1 指定 show、可选的 report 和 channels；每条 channel 有唯一 id 与本地相对 path，各 path 是同一事件流协议的分文件（event 为 delivery，id 为披露编号 copy）。每条 delivery 的 data 含 received、依先后排列的 chain（每跳 seat 与 received）、可选的 declared（sha256 与 length）以及可选的 original（base64 原文字节），并可有说明 note。首跳是实际观察席，末跳是上传席位。declared 与 original 必须同时送达；只有一半时该披露编号标为待核，不进入证据数。

observer-intake 把每个编号归入独立观察、转交原件或冒用三种来件：直送（chain 只有观察席本人）是独立观察；经主持等登记席位转交的原件按首跳登记为真正观察者，上传席位只作参考；文字内登记的观察席与来件首跳不符、或主体由多个观察席署名、或转交席位无资格时判为冒用并逐条列出。两个渠道交来同一编号但内容或登记摘要不符时，整个编号标为待核并列为 contested，不能凑进证据数；同编号完全相同的重复来件按摘要去重。applied 表示接受的观察是否正是已签发报告 inputs.checks 的来源，releaseFingerprint 与 acceptedFingerprint 分别给出已签发与本次接受的观察指纹。

coverage 逐个已选片段显示独立观察数 independent、是否两名独立观察都覆盖 both，以及仍未核的来件。只有一个独立确认或仍有待核来件时，片段不会被两名独立观察覆盖。

observer-ledger 给复核员出具原件账：每条来件记下它在渠道文件中的半开字节区间与 Base64 原文，复算 declared 的字节数与摘要，按 chain 核对实际转交链与最初观察席，列出每条观察对应的已签发范围。同一编号下两份不同的原件（例如倒换同一披露下的两个文本）即使各自登记摘要都能对上，也会因同编号内容不符标为 contested，并在 totals.swaps 中计数。verify-observer-ledger 用原始材料复算整份账。

