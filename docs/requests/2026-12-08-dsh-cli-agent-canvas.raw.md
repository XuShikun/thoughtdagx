## 痛点
1. DSH原生agent会话不支持claudecode等第三方cli(侧边栏会话可以将第三方cli agent调用，但无法持续对话)；
2. 人的思维是非线性的，而会话是线性的,agent支持fork会话分支但无法可视化管理。
3. 探索性研究任务有时候不需要复杂的agent能力，但需要可视化管理发送给LLM的上下文内容，并自由组合。

## 总任务
基于已有开源插件设计一个新的DSH插件，实现DSH agent会话能切换其他CLI agent(如claude code等)执行任务，可视化管理agent fork会话地图，以及白板图式管理对话等功能。

## 项目架构
1. 本项目(thoughtdagx)为白板图式管理对话开源项目的fork，upstream-main分支为上游代码，本项目以该项目为基准进行开发，开发分支为develop
2. ../3rdparty/ 目录为我觉得可能有用的其他第三方开源项目参考，../deepseek-harness为harness框架，这两个目录都只读

## 初步考虑（不一定准确，以代码为准）
1. thoughtdagx插件本支持claude等agent模式，但存在一些问题。
    - 原插件有两种节点，agent节点(可调用工具)和对话节点(纯LLM api调用)
    - 原插件本身有自己的上下文管理机制，和agent上下文管理是两套不同的机制,插件画布的上下文是通过内存进行管理的，而agent的上下文往往通过session.jsonl这种appendonly的文件以及cli agent自身的机制进行管理
    - 原插件的机制为：Wires are the context. Connect conversation paths to use them in the next question. Disconnect a path without deleting the work.
    - 原插件对话节点间的关系有两种：a. 实线：结构边（structural）：下游节点读到源节点的完整上游上下文（整条对话链 + 文件）。虚线 = 引用边（isCrossLink: true）：只传一个围栏 [Reference] 块——默认是源节点的问答摘要 + 一行上游问题来路，不注入整条对话。实线边的关系和agent上下文管理很割裂：
        - agent节点完整上下文注入到对话节点，会给LLM一种“能够调用工具/访问本地文件等agent能力的错觉”
        - 对话节点向agent节点注入，也可能限制agent能力，由于tools的改变，也不会享受LLM缓存命中的成本优势。
        - 画布是支持编辑节点的，如果编辑agent节点，或者改变了其上游的记录，只会影响插件自身的compiled context，agent实际的会话实际是不会变化的
    - 画布支持agent节点这个功能是有必要做的，能够带来这些收益：不同agent可能运行在不同工作区，放到同一个画板能够共享上下文，也能扩展画板的功能。但是当前的实现方式需要改变，我的考虑如下（仅供参考，最终方案以及目标由你思考后决定，方案要elegant）
        - 画布显式区分agent节点和对话节点，唯一的区分标志是这个节点使用的是agent会话管理还是画布的compiled context管理，默认节点还是画布对话节点
        - 对话节点和agent节点间的连线交互需要重新设计，两者本来就是不同的上下文管理机制，如果互相连接，用户意图应该是将上游的上下文链作为user输入的一部分传入下游的上下文管理机制中，两种不同的节点间连线的含义和节点内连线含义应该是不同的，不同节点间上下文其实是不连续的，相同节点内连续，考虑如何可视化展示更优雅。
        - 如果采用和相同节点内的同一种线，首先对用户不友好，用户并不清楚内部机制，其次，上游节点如果修改，agent节点是更新不了上下文的。我的想法是将不同节点间的连线作为一次性的全量注入，注入之后上游变化了也不需要更新下游节点上下文；上游变化能自动更新下游节点的特性，本就是插件的普通对话节点功能（上下文由插件管理），agent节点不支持这个特性。如果用户想要实现这种自动更新，可以设计一个功能，显式将agent节点(同session内所有)转为对话节点，交由compiled context管理。逆向：插件节点转agent节点不需要支持，考虑转agent节点时显式警告用户。
    - 原插件的agent功能是通过cli直接实现的，扩展性不足，本次考虑使用官方sdk `@../3rdparty/claude-agent-sdk-typescript`
    - 画布agent节点内逻辑考虑使用sdk原生支持的fork功能:删除节点代表删除该节点以下所有节点（对应sdk file checkpointing功能），需要分析sdk是否支持回退agent所做的文件修改，还是仅回退对话(最好能根据sdk支持情况做成用户可选)。也要考虑如何区别展示不同会话;agent节点的上下文修改逻辑和session管理机制类似，不能修改LLM响应，如果修改user query，相当于rewind（对应sdk file checkpointing功能）到对应节点后，从当前节点继续会话内容。
    - 画布文档、附件等节点注入agent节点时，参考cli agent的实现，此时应该只保留 `@<文件路径指针>` 即可，agent会自己检索阅读
2. 非线性agent会话管理的方式参考 `@3rdparty/dsh-synapse` ，这里有个问题，最终的插件形态是否需要两个ui，一个类似synapse的会话地图，一个画布ui。我当前的想法是仅画布，理由如下(需要你结合代码分析是否可行、优雅)：
    - 画布ui区分agent节点和普通对话节点后，其中的agent节点分叉功能都是原生agent fork能力，和synapse的会话地图功能类似，两个视图冗余
    - 画布ui的agent节点可以参考synapse的会话地图的功能，实现会话和dsh侧边栏会话的跳转功能
    - 至于synapse的旁路对话功能(对话不进入agent session上下文管理),本质上就是1中讨论的agent节点连接到普通对话节点的一个子功能，即单节点的旁路对话。思考是否有必要扩展实现多agent节点注入到一个普通对话节点（需要考虑多个节点存在重叠上游的情况应该怎么办）
    - `@3rdparty/claudecode/docs/btw-mechanism.md` 为claudecode cli实现的旁路对话功能，设计旁路对话时可以参考提示词等相关设计

3. dsh侧边栏会话集成原生的claude agent sdk实现参考： `@3rdparty/relay-dsh-plugin-claude`，画布查看agent节点(节点代表某轮对话)详情时，也要采用类似的展示方式

4. 细节问题还有很多，如上考虑并不一定准确、优雅，因此不要将其作为规范，抓住重要决策点逐个讨论后确立最终方案

## 边界
1. UI的设计要提前给出原型，不要直接决策照搬开源项目，因为我对参考项目的具体细节也不是很清楚
2. 当前阶段仅需要集成claude agent sdk，原生dsh的agent能力以及其他第三方cli agent的集成暂时不做，但框架设计需要考虑模块化、扩展性