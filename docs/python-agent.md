# 跟着一道题读懂灯下的 Python Agent

从 [workflow.py](../src/main/resources/python/workflow.py) 的 `answer(data, call)` 开始读。每次提问只启动一个独立解释器。一次提问可以多次请求模型，直到拿到答案或达到六轮上限。

## 先在电脑上试试

从仓库根目录运行以下命令。只用 Python 3.9+ 标准库，无需模型账号。

```sh
python -B -m unittest discover -s src/test/python -v
python -B src/test/python/test_workflow.py WorkflowTest.test_textbook_round_trip -v
```

试着打开 [这道离线练习](../src/test/python/test_workflow.py)，在 `call` 里加一行 `print(op)`。不要在正式工作进程里打印，标准输出用来传输消息。

| 你会看到 | 发生了什么 |
| --- | --- |
| model | 把“沿闭合曲线走一圈的位移？”和当前可用工具交给模型 |
| reset | 模型选择查教材，清除刚刚输出的过渡文字 |
| tool | 执行 search_knowledge，取到模拟的物理教材第 6 页 |
| model | 模型结合查到的资料生成答案，Python 返回答案、步骤和工具记录 |

`messages` 是列表。每条消息都是字典。执行 `messages.append(...)` 会改变原列表。函数 `call("model", messages=messages)` 把当前列表交给模型，返回这一步的结果。练习中可以把模拟工具改成返回空结果，再写一个测试说明接下来应走哪一步。

## 程序如何分工

1. [AssistantService](../src/main/java/io/github/likeelysia/formalagent/service/AssistantService.java) 校验会话，读取当前用户的档案、长期记忆和短期上下文。Python 的 `history_for` 按预算挑选完整轮次。
2. [AgentService](../src/main/java/io/github/likeelysia/formalagent/agent/AgentService.java) 把允许使用的工具名交给 Python。Python 决定何时请求模型、查询教材、允许联网、结束回答。Java 按当前账号执行具体工具、向量检索和模型 HTTP 请求。模型不能指定生词本所属账号。
3. Java 把流式正文直接发给浏览器。Python 发出的 reset 让网页撤销工具轮的过渡文字。取消或通信中断会终止本轮，不自动切回旧版重放。成功后 Java 统一记录会话和用量。
4. [memory.py](../src/main/resources/python/memory.py) 组织摘要、筛选记忆候选、处理对账建议。Java 负责筛除寒暄、校验可修改的记录、写盘和重试进度。图片路径和账号信息也由 Java 校验，Python 按序号调度识图并组织题干。
5. [PythonWorker](../src/main/java/io/github/likeelysia/formalagent/agent/PythonWorker.java) 从 JAR 内的固定资源组装临时 pyz，通过本机管道逐行交换 JSON。密钥保留在 Java，模型文本只当作数据。解释器以应用账号运行，进程隔离不提供操作系统沙箱。

## 运行与验证

- 本地使用 JDK 17+ 和 Python 3.9+。Windows 默认执行 python，其他系统默认 python3，也可在启动应用之前设环境变量 FA_AGENT_PYTHON 为解释器的绝对路径，不附加参数。需要可写的 Java 临时目录。修改 Python 文件后重新打包。
- 启动时会运行 Python 通信自检。启动成功后 /api/health 的 agentEngine 为 python。degraded 反映向量服务的健康探测状态，两者分开看。
- 同时最多四个解释器，排队五秒。每轮至多十二次工具调用，单条协议消息上限 8 MiB。管道等待上限十二秒，不含模型和工具本身的等待时间。原模型并发和超时策略继续生效。
- 用下面的命令运行工程测试和本地端到端检查。后者使用临时数据、随机口令、本机模拟模型，不消耗真实 API 额度。真库检索测试另需本地教材及 8090 端口的向量服务。

```sh
mvn package
python scripts/smoke_python_agent.py target/talk-to-textbook-0.1.0-SNAPSHOT.jar
```

发布前保存旧 JAR 和可恢复的数据备份。先在临时目录验证候选 JAR，切换后复查登录、健康状态、知识条数及未登录访问限制。异常时恢复旧 JAR 并重启。代码回退不应覆盖切换后用户新增的学习数据。
