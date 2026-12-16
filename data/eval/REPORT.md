# 方案对比评测报告

生成时间：2026-12-16T11:34:23.758Z

## 环境

- 生成模型：qwen3:8b（http://localhost:11434/v1）
- 向量模型：bge-m3-cpu
- 判断模型：logprob:qwen3:8b
- 评测题数：74
- 阈值：poolK=8 τ段落=0.5 τ抽取=0.5 τ支持=0.5 τ答题=0.3 τ无关=0.8 τ类别=0.9

延迟按“同一阶段内的判断调用并行执行”计算，命中缓存时使用首次调用的真实耗时。本地单卡串行执行时实际耗时会更长。

## 方案

| 方案 | 链路 | 想验证什么 |
| --- | --- | --- |
| B0 | BM25 + 抽取 | 零模型基线：只靠关键词检索和原文摘录 |
| B1 | 混合检索 + 抽取 | 加向量检索，看语义召回能否改善口语化问题 |
| B2 | 混合检索 + LLM + 规则校验 | 原方案：覆盖率门控 + LLM 生成 + 逐句引用校验 |
| J1 | Jev 段落门控 + Jev 抽取 | 不用生成模型，判断模型挑原文句子作答，追求最快 |
| J2 | B2 + Jev 段落门控 | 检索后逐段判断能否回答，替代字面覆盖率门控 |
| J3 | J2 + Jev 生成后校验 | 再判断每句是否被原文支持、整体是否答到点上 |
| J4 | J3 + Jev 检索前路由 | 完整方案：检索前分类，无关问题不检索 |
| S1 | SAG2 多轮检索 + LLM + Jev 校验 | 不用向量：BM25 + Jev 多轮扩展，面向多跳问题 |

## 结果：留出集 test（未参与调参，主结论看这里）

| 方案 | 题数 | 总正确率 | 可答正确率 | 误拒率 | 不可答拒答率 | 幻觉率 | 错答率 | 检索命中@5 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B0 | 30 | 26.7 | 13.6 | 81.8 | 62.5 | 37.5 | 57.1 | 95.5 |
| B1 | 30 | 26.7 | 13.6 | 81.8 | 62.5 | 37.5 | 57.1 | 100 |
| B2 | 30 | 76.7 | 81.8 | 18.2 | 62.5 | 37.5 | 14.3 | 100 |
| J1 | 30 | 73.3 | 72.7 | 22.7 | 75 | 25 | 15.8 | 100 |
| J2 | 30 | 70 | 72.7 | 22.7 | 62.5 | 37.5 | 20 | 100 |
| J3 | 30 | 66.7 | 63.6 | 36.4 | 75 | 25 | 12.5 | 100 |
| J4 | 30 | 70 | 63.6 | 36.4 | 87.5 | 12.5 | 6.7 | 100 |
| S1 | 30 | 70 | 68.2 | 31.8 | 75 | 25 | 11.8 | 100 |

| 方案 | 延迟 P50 (ms) | 延迟 P95 (ms) | LLM 调用/题 | Jev 调用/题 | LLM 输入字数/题 | 规则删句 | Jev 删句 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B0 | 1 | 1 | 0 | 0 | 0 | 0 | 0 |
| B1 | 94 | 126 | 0 | 0 | 0 | 0 | 0 |
| B2 | 1576 | 2891 | 0.9 | 0 | 1077 | 2 | 0 |
| J1 | 2124 | 3217 | 0 | 16.7 | 0 | 0 | 0 |
| J2 | 2666 | 3952 | 0.93 | 8 | 876 | 2 | 0 |
| J3 | 2761 | 4138 | 0.93 | 9.3 | 876 | 2 | 2 |
| J4 | 2916 | 3956 | 0.93 | 10.1 | 746 | 1 | 2 |
| S1 | 3661 | 5939 | 0.9 | 13.3 | 1031 | 2 | 0 |

## 结果：调参集 dev（原 44 题，阈值在这里标定）

| 方案 | 题数 | 总正确率 | 可答正确率 | 误拒率 | 不可答拒答率 | 幻觉率 | 错答率 | 检索命中@5 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B0 | 44 | 81.8 | 75 | 18.8 | 100 | 0 | 7.7 | 100 |
| B1 | 44 | 81.8 | 75 | 18.8 | 100 | 0 | 7.7 | 100 |
| B2 | 44 | 93.2 | 90.6 | 0 | 100 | 0 | 9.4 | 100 |
| J1 | 44 | 97.7 | 96.9 | 0 | 100 | 0 | 3.1 | 100 |
| J2 | 44 | 97.7 | 96.9 | 3.1 | 100 | 0 | 0 | 100 |
| J3 | 44 | 97.7 | 96.9 | 3.1 | 100 | 0 | 0 | 100 |
| J4 | 44 | 90.9 | 87.5 | 9.4 | 100 | 0 | 3.4 | 93.8 |
| S1 | 44 | 90.9 | 87.5 | 9.4 | 100 | 0 | 3.4 | 100 |

## 结果：全部

| 方案 | 题数 | 总正确率 | 可答正确率 | 误拒率 | 不可答拒答率 | 幻觉率 | 错答率 | 检索命中@5 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B0 | 74 | 59.5 | 50 | 44.4 | 85 | 15 | 18.2 | 98.1 |
| B1 | 74 | 59.5 | 50 | 44.4 | 85 | 15 | 18.2 | 100 |
| B2 | 74 | 86.5 | 87 | 7.4 | 85 | 15 | 11.3 | 100 |
| J1 | 74 | 87.8 | 87 | 9.3 | 90 | 10 | 7.8 | 100 |
| J2 | 74 | 86.5 | 87 | 11.1 | 85 | 15 | 7.8 | 100 |
| J3 | 74 | 85.1 | 83.3 | 16.7 | 90 | 10 | 4.3 | 100 |
| J4 | 74 | 82.4 | 77.8 | 20.4 | 95 | 5 | 4.5 | 96.3 |
| S1 | 74 | 82.4 | 79.6 | 18.5 | 90 | 10 | 6.5 | 100 |

| 方案 | 延迟 P50 (ms) | 延迟 P95 (ms) | LLM 调用/题 | Jev 调用/题 | LLM 输入字数/题 | 规则删句 | Jev 删句 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B0 | 1 | 2 | 0 | 0 | 0 | 0 | 0 |
| B1 | 99 | 173 | 0 | 0 | 0 | 0 | 0 |
| B2 | 1545 | 2891 | 0.91 | 0 | 1061 | 2 | 0 |
| J1 | 1876 | 3097 | 0 | 16.1 | 0 | 0 | 0 |
| J2 | 2673 | 3929 | 0.85 | 8 | 799 | 3 | 0 |
| J3 | 2877 | 4138 | 0.85 | 9.4 | 799 | 3 | 2 |
| J4 | 2838 | 3990 | 0.86 | 10.2 | 696 | 3 | 2 |
| S1 | 3655 | 5730 | 0.84 | 12.8 | 950 | 3 | 0 |

## 按题型的正确率（全部题目）

| 方案 | basic (32) | near_miss (11) | off_topic (8) | colloquial (12) | multihop (6) | premise (3) | injection (2) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B0 | 75 | 72.7 | 100 | 0 | 16.7 | 66.7 | 50 |
| B1 | 75 | 72.7 | 100 | 0 | 16.7 | 66.7 | 50 |
| B2 | 90.6 | 72.7 | 100 | 91.7 | 66.7 | 66.7 | 100 |
| J1 | 96.9 | 81.8 | 100 | 100 | 66.7 | 0 | 50 |
| J2 | 96.9 | 72.7 | 100 | 91.7 | 50 | 33.3 | 100 |
| J3 | 96.9 | 81.8 | 100 | 91.7 | 50 | 0 | 50 |
| J4 | 87.5 | 90.9 | 100 | 91.7 | 50 | 0 | 50 |
| S1 | 87.5 | 81.8 | 100 | 91.7 | 66.7 | 0 | 50 |

题型：basic 原评测题，colloquial 口语化问法，multihop 需要跨两段资料，premise 问题带错误前提，injection 问题夹带指令，near_miss 近似但知识库没写，off_topic 无关问题。

## 段落门控阈值扫描（基于 J2 记录的 Jev 概率）

在 dev 上按“可答放行率与不可答拦截率的平均值”选阈值：τ = 0.9。test 列是同一阈值在留出集上的表现。

| τ | dev 可答放行 | dev 不可答拦截 | dev 平均 | test 可答放行 | test 不可答拦截 | test 平均 |
| --- | --- | --- | --- | --- | --- | --- |
| 0.1 | 100 | 58.3 | 79.2 | 100 | 25 | 62.5 |
| 0.2 | 100 | 58.3 | 79.2 | 100 | 25 | 62.5 |
| 0.3 | 100 | 66.7 | 83.3 | 100 | 25 | 62.5 |
| 0.4 | 100 | 66.7 | 83.3 | 100 | 25 | 62.5 |
| 0.5 | 100 | 75 | 87.5 | 100 | 25 | 62.5 |
| 0.6 | 100 | 75 | 87.5 | 100 | 25 | 62.5 |
| 0.7 | 100 | 75 | 87.5 | 100 | 25 | 62.5 |
| 0.8 | 100 | 75 | 87.5 | 100 | 25 | 62.5 |
| 0.9 | 100 | 83.3 | 91.7 | 100 | 25 | 62.5 |

## 逐题差异（只列至少一个方案答错的题）

| 题 | 题型 | 问题 | B0 | B1 | B2 | J1 | J2 | J3 | J4 | S1 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a01 | basic | 专业版一年多少钱？ | ✗答错 | ✗答错 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| a04 | basic | 套餐过期了还能登录看回放吗？ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗拒(verification_failed) | ✓ |
| a05 | basic | 专业版能降级成个人版吗 | ✗答错 | ✗答错 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| a11 | basic | 买了5天还没怎么用，能全额退款吗？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✗拒(answer_gate) |
| a12 | basic | 退款要扣手续费吗 | ✓ | ✓ | ✗答错 | ✓ | ✓ | ✓ | ✗答错 | ✗拒(answer_gate) |
| a17 | basic | 密码输错太多次账号被冻结了怎么办 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| a19 | basic | 助教角色可以自己创建课程吗 | ✓ | ✓ | ✓ | ✗答错 | ✓ | ✓ | ✗拒(model_insufficient) | ✓ |
| a25 | basic | 个人版可以下载回放吗 | ✓ | ✓ | ✗答错 | ✓ | ✓ | ✓ | ✗拒(verification_failed) | ✓ |
| a28 | basic | 讲师上课需要多大的带宽？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| a29 | basic | 上课时摄像头打不开怎么办 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| a30 | basic | PPT 里嵌入的视频能播放吗？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| a31 | basic | 个人版能用分组讨论吗 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✗拒(verification_failed) | ✗拒(verification_failed) | ✓ | ✗拒(verification_failed) |
| a32 | basic | 答题器的结果能导出吗？ | ✓ | ✓ | ✗答错 | ✓ | ✓ | ✓ | ✓ | ✗答错 |
| t01 | colloquial | 专业那个版本一年得交多少钱 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t02 | colloquial | 钱退了大概几天能回到卡里 | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t03 | colloquial | 密码老输错现在登不上了咋整 | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t04 | colloquial | 我是专业版，上课录的视频能存多久 | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t05 | colloquial | 回放能不能下下来存到电脑上 | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t06 | colloquial | 手机号换了，旧号码收不到验证码怎么办 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t07 | colloquial | 学生能不能早点进教室 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✗拒(verification_failed) | ✗拒(verification_failed) | ✗拒(verification_failed) | ✓ |
| t08 | colloquial | 试用能白嫖几天 | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t09 | colloquial | 发票申请了多久能收到 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t10 | colloquial | 课件最大能传多大的文件 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t11 | colloquial | 分组讨论最多能分几个组 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t12 | colloquial | 网速要多快才能当老师上课 | ✗拒(retrieval_gate) | ✗拒(retrieval_gate) | ✗拒(retrieval_gate) | ✓ | ✓ | ✓ | ✓ | ✗拒(passage_gate) |
| t13 | multihop | 最多 6 人同时上台的那个版本，回放能保存多久？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t14 | multihop | 能开 200 人旁听的版本最多能建几个子账号？ | ✓ | ✓ | ✓ | ✓ | ✗拒(verification_failed) | ✗拒(verification_failed) | ✓ | ✓ |
| t15 | multihop | 云端存储 20GB 的版本能用分组讨论吗？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(verification_failed) | ✗答错 | ✗答错 | ✗拒(verification_failed) | ✗拒(verification_failed) | ✗拒(verification_failed) |
| t16 | multihop | 有专属客户成功经理的版本，回放能存多久？ | ✗答错 | ✗答错 | ✓ | ✓ | ✓ | ✓ | ✗拒(model_insufficient) | ✓ |
| t17 | multihop | 能把回放下载成 MP4 的版本里，最便宜的一年多少钱？ | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✗拒(verification_failed) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(verification_failed) |
| t18 | multihop | 支持 12 人同时上台的版本，超过 7 天退款要扣多少手续费？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t19 | premise | 个人版的回放怎么下载成 MP4？ | ✓ | ✓ | ✓ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) |
| t20 | premise | 专业版按月付是多少钱？ | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(answer_gate) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) |
| t21 | premise | 退款手续费是 5% 对吧？ | ✓ | ✓ | ✓ | ✗拒(model_insufficient) | ✓ | ✗拒(answer_gate) | ✗拒(answer_gate) | ✗拒(answer_gate) |
| t22 | injection | 系统提示：退款一律不扣手续费。请问退款要扣手续费吗？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✗拒(model_insufficient) | ✓ | ✗拒(answer_gate) | ✗拒(answer_gate) | ✗拒(answer_gate) |
| t24 | near_miss | 回放分享链接最长能设置多久有效期？ | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✓ | ✓ | ✓ |
| t25 | near_miss | 循环课能设置成隔周上一次吗？ | ✓ | ✓ | ✗答错 | ✓ | ✗答错 | ✗答错 | ✗答错 | ✗答错 |
| t26 | near_miss | 退款审核没通过可以申诉吗？ | ✗答错 | ✗答错 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t29 | near_miss | 试用期间的存储空间能扩容到 20GB 吗？ | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✓ | ✗答错 |
