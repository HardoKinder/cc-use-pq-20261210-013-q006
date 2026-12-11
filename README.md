# 教学工具路演证据流核验台

教研活动的主持、演示人员和独立观察席使用离线工作台复核演示片段。所有示例均为合成活动。工作台保存能追及原始字节的内部档案，另提供公开片段清单。

## 协议

输入为 UTF-8，以 LF 或 CRLF 分行，空行完结一条记录。每条包含唯一 event 和 id，id 标识会话，多个 data 行拼成一个 JSON 对象。冒号起始行是注释。坏记录恢复到下一个空行。原件位置用半开字节区间，支持任意读块大小。

来源清单 sources 含唯一 id 与本地相对 path。活动目录有 show、rooms 和 seats，席位含 id、room、role。主持席 moderator 开闭和登记答辩，演示席 operator 登记操作与片段，观察席 observer 独立出具核查。

- 公共事件属性为 sequence、minute、received 和 seat。open 含 team、room。step 含 tool、result（done 或 error）、note。answer 含 topic、text。clip 含 clip、半开范围 start 和 end、access（public 或 internal）。close 的 outcome 为 complete 或 abandoned。
- 独立观察文件的 checks 包含 id、session、clip、seat、seen、观察范围和 verdict（confirmed 或 obscured）。有效观察覆盖整个片段。会话需要有效闭幕与成功操作，观察证据有冲突时暂停放行。
- 发布接收文件格式为 show-receipts/1，含 show、签发摘要 report、distributor 和 copies。每项有 session、clip、begin、end、received、disposition（ready 或 declined）。签发之前的来单与未批准的片段单独登记。

## 使用

使用 Node.js 22 和锁定依赖构建。npm run desk -- --help 可查看入口。preview、issue 按收件截止时间计算结论。verify 用原始输入复算。evidence 面向工作人员复核原字节，public 只列出准许发布的片段。changes 比较两个期次。reconcile 和 verify-reconciliation 对签发范围及实际交付接收记录进行复核。witness 检验一次发布所需的两名独立旁观确认，verify-witness 由复核员按原件账重读原字节。

npm test 执行全部测试。npm run acceptance 验收早晚两期、逐字节解析、独立观察、原件核对和历史档复算。

## 排映、现场回单和异常处理

schedule 读取 show-programme/1 计划。该计划指定 show、report、edition、slots 和 requests。场次包含 id、room、begin、end、capacity。申请包含 id、session、clip、audience、priority、submitted 和依先后排列的 preference 场次编号。已批准片段按优先级及收件时点安排，按实用时长和场地冲突检查。一段片只能在一期计划中安排一次。verify-schedule 可复算已签发的安排，compare-schedules 帮助查变动。

venue 对照已签发安排核对 show-venue/1 格式的真实放映复核。填写 programme 摘要、show、具备房间资格的 seats 和 observations。观察行记载 id、seat、request、room、from、to、recorded、audience 和 result。结果为 played、interrupted 或 cancelled。有争议的记录与未经授权的来源分别显示。verify-venue 用原始材料复核已经签发的核对单。

triage 汇总已签发的异常。followup 对比不同期次。audit-intake 复查某个来件原始半开字节区间里与异常相交的确切记录，可能损坏的原文以 Base64 回传。recover 可对原始问题提供另行签认的补证、豁免和重新打开。show-repairs/1 修复日志需绑定原报告摘要和实际问题内容，记录 desks 和 tickets。问题不因其他报告中存在相似条目而被关闭。

## 旁观确认与原件账

路演片段的发布需要两名真正独立的旁观者确认。witness 读取 show-witness-desk/1 登记文件（show、签发摘要 report、渠道 channels，如场务与主办方）和 event: note 收件流。每条 note 的 data 含 session、clip、observer（实际观察席）、uploader（上传席位）、channel、chain（实际转交链）、观察范围 start 与 end、verdict、seen、received 及申报投递渠道 copies。上传席位与实际观察席不必相同：志愿者可自投两个渠道，独立观察者也可委托主持转交。转交链必须自观察者起、至上载席位止，观察者须为观察席；对不上的按冒用登记。

同一编号须各申报渠道副本齐全且内容一致方为有效；凭据只有一半或两个渠道的同编号内容不符时列为待核，显示出来但禁止凑进证据数。重传的相同副本只算一份。片段须两名不同观察席 confirmed 且各自覆盖整个片段方可放行，编辑可看出两名独立观察是否都覆盖已选片段。witness --output 签发 show-witness-ledger/1 原件账，逐副本登记半开字节区间、摘要与转交链；verify-witness 由复核员按实际转交链重读原字节并检验最初观察来源，倒换同一披露下的两个文本也能发现来源不合。
