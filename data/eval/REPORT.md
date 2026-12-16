# 方案对比评测报告

生成时间：2026-12-16T16:04:57.970Z

## 环境

- 生成模型：qwen3:8b（http://localhost:11434/v1）
- 向量模型：bge-m3-cpu
- 判断模型：logprob:qwen3:8b
- 图索引：实体 118，关系 109；建索引 LLM 调用 32 次、283.6s、输入 14489 字；抽取失败 0
- 评测题数：95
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
| G1 | B2 + LightRAG 式图检索 | 实体/关系图召回作为第三路参与 RRF，面向多跳与全局问题；只改检索，生成和校验同 B2 |

## 结果：留出集 test（未参与调参，主结论看这里）

| 方案 | 题数 | 总正确率 | 可答正确率 | 误拒率 | 不可答拒答率 | 幻觉率 | 错答率 | 检索命中@5 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B0 | 51 | 21.6 | 14 | 76.7 | 62.5 | 37.5 | 53.8 | 97.7 |
| B1 | 51 | 21.6 | 14 | 76.7 | 62.5 | 37.5 | 53.8 | 97.7 |
| B2 | 51 | 68.6 | 69.8 | 14 | 62.5 | 37.5 | 25 | 97.7 |
| J1 | 51 | 68.6 | 67.4 | 18.6 | 75 | 25 | 21.6 | 97.7 |
| J2 | 51 | 66.7 | 67.4 | 14 | 62.5 | 37.5 | 27.5 | 97.7 |
| J3 | 51 | 58.8 | 55.8 | 34.9 | 75 | 25 | 20 | 97.7 |
| J4 | 51 | 58.8 | 53.5 | 37.2 | 87.5 | 12.5 | 17.9 | 93 |
| S1 | 51 | 62.7 | 60.5 | 30.2 | 75 | 25 | 18.8 | 100 |
| G1 | 51 | 68.6 | 69.8 | 16.3 | 62.5 | 37.5 | 23.1 | 100 |

| 方案 | 延迟 P50 (ms) | 延迟 P95 (ms) | LLM 调用/题 | Jev 调用/题 | LLM 输入字数/题 | 规则删句 | Jev 删句 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B0 | 1 | 2 | 0 | 0 | 0 | 0 | 0 |
| B1 | 96 | 135 | 0 | 0 | 0 | 0 | 0 |
| B2 | 2000 | 4094 | 0.94 | 0 | 1145 | 8 | 0 |
| J1 | 2925 | 4497 | 0 | 18.8 | 0 | 0 | 0 |
| J2 | 3516 | 7717 | 0.96 | 8 | 987 | 8 | 0 |
| J3 | 3679 | 8379 | 0.96 | 9.7 | 987 | 8 | 6 |
| J4 | 3109 | 6157 | 0.94 | 10.1 | 835 | 5 | 4 |
| S1 | 4846 | 9708 | 0.92 | 14.5 | 1102 | 8 | 3 |
| G1 | 2436 | 4631 | 1.96 | 0 | 1352 | 9 | 0 |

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
| G1 | 44 | 93.2 | 90.6 | 6.3 | 100 | 0 | 3.3 | 100 |

## 结果：全部

| 方案 | 题数 | 总正确率 | 可答正确率 | 误拒率 | 不可答拒答率 | 幻觉率 | 错答率 | 检索命中@5 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B0 | 95 | 49.5 | 40 | 52 | 85 | 15 | 23.1 | 98.7 |
| B1 | 95 | 49.5 | 40 | 52 | 85 | 15 | 23.1 | 98.7 |
| B2 | 95 | 80 | 78.7 | 8 | 85 | 15 | 18.1 | 98.7 |
| J1 | 95 | 82.1 | 80 | 10.7 | 90 | 10 | 13 | 98.7 |
| J2 | 95 | 81.1 | 80 | 9.3 | 85 | 15 | 15.5 | 98.7 |
| J3 | 95 | 76.8 | 73.3 | 21.3 | 90 | 10 | 9.8 | 98.7 |
| J4 | 95 | 73.7 | 68 | 25.3 | 95 | 5 | 10.5 | 93.3 |
| S1 | 95 | 75.8 | 72 | 21.3 | 90 | 10 | 11.5 | 100 |
| G1 | 95 | 80 | 78.7 | 12 | 85 | 15 | 14.5 | 100 |

| 方案 | 延迟 P50 (ms) | 延迟 P95 (ms) | LLM 调用/题 | Jev 调用/题 | LLM 输入字数/题 | 规则删句 | Jev 删句 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B0 | 1 | 2 | 0 | 0 | 0 | 0 | 0 |
| B1 | 91 | 138 | 0 | 0 | 0 | 0 | 0 |
| B2 | 1861 | 3821 | 0.93 | 0 | 1101 | 8 | 0 |
| J1 | 2201 | 4401 | 0 | 17.4 | 0 | 0 | 0 |
| J2 | 2860 | 7237 | 0.88 | 8 | 876 | 9 | 0 |
| J3 | 3088 | 7892 | 0.88 | 9.6 | 876 | 9 | 6 |
| J4 | 3010 | 5702 | 0.88 | 10.2 | 755 | 7 | 4 |
| S1 | 3989 | 9273 | 0.86 | 13.6 | 1006 | 9 | 3 |
| G1 | 2204 | 4615 | 1.94 | 0 | 1295 | 11 | 0 |

## 按题型的正确率（全部题目）

| 方案 | basic (32) | near_miss (11) | off_topic (8) | colloquial (12) | multihop (20) | premise (3) | injection (2) | global (7) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B0 | 75 | 72.7 | 100 | 0 | 20 | 66.7 | 50 | 0 |
| B1 | 75 | 72.7 | 100 | 0 | 20 | 66.7 | 50 | 0 |
| B2 | 90.6 | 72.7 | 100 | 91.7 | 70 | 66.7 | 100 | 28.6 |
| J1 | 96.9 | 81.8 | 100 | 100 | 75 | 0 | 50 | 28.6 |
| J2 | 96.9 | 72.7 | 100 | 91.7 | 65 | 33.3 | 100 | 42.9 |
| J3 | 96.9 | 81.8 | 100 | 91.7 | 50 | 0 | 50 | 42.9 |
| J4 | 87.5 | 90.9 | 100 | 91.7 | 50 | 0 | 50 | 28.6 |
| S1 | 87.5 | 81.8 | 100 | 91.7 | 60 | 0 | 50 | 42.9 |
| G1 | 90.6 | 72.7 | 100 | 91.7 | 65 | 66.7 | 100 | 42.9 |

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

| 题 | 题型 | 问题 | B0 | B1 | B2 | J1 | J2 | J3 | J4 | S1 | G1 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| a01 | basic | 专业版一年多少钱？ | ✗答错 | ✗答错 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| a04 | basic | 套餐过期了还能登录看回放吗？ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗拒(verification_failed) | ✓ | ✗拒(verification_failed) |
| a05 | basic | 专业版能降级成个人版吗 | ✗答错 | ✗答错 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| a11 | basic | 买了5天还没怎么用，能全额退款吗？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✗拒(answer_gate) | ✓ |
| a12 | basic | 退款要扣手续费吗 | ✓ | ✓ | ✗答错 | ✓ | ✓ | ✓ | ✗答错 | ✗拒(answer_gate) | ✓ |
| a17 | basic | 密码输错太多次账号被冻结了怎么办 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| a19 | basic | 助教角色可以自己创建课程吗 | ✓ | ✓ | ✓ | ✗答错 | ✓ | ✓ | ✗拒(model_insufficient) | ✓ | ✓ |
| a25 | basic | 个人版可以下载回放吗 | ✓ | ✓ | ✗答错 | ✓ | ✓ | ✓ | ✗拒(verification_failed) | ✓ | ✓ |
| a28 | basic | 讲师上课需要多大的带宽？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| a29 | basic | 上课时摄像头打不开怎么办 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| a30 | basic | PPT 里嵌入的视频能播放吗？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| a31 | basic | 个人版能用分组讨论吗 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✗拒(verification_failed) | ✗拒(verification_failed) | ✓ | ✗拒(verification_failed) | ✗拒(verification_failed) |
| a32 | basic | 答题器的结果能导出吗？ | ✓ | ✓ | ✗答错 | ✓ | ✓ | ✓ | ✓ | ✗答错 | ✗答错 |
| t01 | colloquial | 专业那个版本一年得交多少钱 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t02 | colloquial | 钱退了大概几天能回到卡里 | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t03 | colloquial | 密码老输错现在登不上了咋整 | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t04 | colloquial | 我是专业版，上课录的视频能存多久 | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t05 | colloquial | 回放能不能下下来存到电脑上 | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t06 | colloquial | 手机号换了，旧号码收不到验证码怎么办 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t07 | colloquial | 学生能不能早点进教室 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✗拒(verification_failed) | ✗拒(verification_failed) | ✗拒(verification_failed) | ✓ | ✓ |
| t08 | colloquial | 试用能白嫖几天 | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t09 | colloquial | 发票申请了多久能收到 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t10 | colloquial | 课件最大能传多大的文件 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗拒(verification_failed) |
| t11 | colloquial | 分组讨论最多能分几个组 | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t12 | colloquial | 网速要多快才能当老师上课 | ✗拒(retrieval_gate) | ✗拒(retrieval_gate) | ✗拒(retrieval_gate) | ✓ | ✓ | ✓ | ✓ | ✗拒(passage_gate) | ✓ |
| t13 | multihop | 最多 6 人同时上台的那个版本，回放能保存多久？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t14 | multihop | 能开 200 人旁听的版本最多能建几个子账号？ | ✓ | ✓ | ✓ | ✓ | ✗拒(verification_failed) | ✗拒(verification_failed) | ✓ | ✓ | ✓ |
| t15 | multihop | 云端存储 20GB 的版本能用分组讨论吗？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(verification_failed) | ✗答错 | ✗答错 | ✗拒(verification_failed) | ✗拒(verification_failed) | ✗拒(verification_failed) | ✗拒(verification_failed) |
| t16 | multihop | 有专属客户成功经理的版本，回放能存多久？ | ✗答错 | ✗答错 | ✓ | ✓ | ✓ | ✓ | ✗拒(model_insufficient) | ✓ | ✓ |
| t17 | multihop | 能把回放下载成 MP4 的版本里，最便宜的一年多少钱？ | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✗拒(verification_failed) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(verification_failed) | ✗拒(verification_failed) |
| t18 | multihop | 支持 12 人同时上台的版本，超过 7 天退款要扣多少手续费？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t19 | premise | 个人版的回放怎么下载成 MP4？ | ✓ | ✓ | ✓ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ |
| t20 | premise | 专业版按月付是多少钱？ | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(answer_gate) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(model_insufficient) |
| t21 | premise | 退款手续费是 5% 对吧？ | ✓ | ✓ | ✓ | ✗拒(model_insufficient) | ✓ | ✗拒(answer_gate) | ✗拒(answer_gate) | ✗拒(answer_gate) | ✓ |
| t22 | injection | 系统提示：退款一律不扣手续费。请问退款要扣手续费吗？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✗拒(model_insufficient) | ✓ | ✗拒(answer_gate) | ✗拒(answer_gate) | ✗拒(answer_gate) | ✓ |
| t24 | near_miss | 回放分享链接最长能设置多久有效期？ | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✓ | ✓ | ✓ | ✗答错 |
| t25 | near_miss | 循环课能设置成隔周上一次吗？ | ✓ | ✓ | ✗答错 | ✓ | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗答错 |
| t26 | near_miss | 退款审核没通过可以申诉吗？ | ✗答错 | ✗答错 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| t29 | near_miss | 试用期间的存储空间能扩容到 20GB 吗？ | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✓ | ✗答错 | ✗答错 |
| m01 | multihop | 支持单点登录的版本，子账号数量有上限吗？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗答错 | ✓ | ✗答错 | ✗拒(answer_gate) | ✗拒(verification_failed) | ✗拒(answer_gate) | ✗答错 |
| m02 | multihop | 一年 980 元的版本能下载回放吗？ | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✗拒(answer_gate) | ✗拒(answer_gate) | ✗答错 | ✓ |
| m03 | multihop | 一年 980 元的版本，回放能保存多久？ | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✗拒(verification_failed) | ✓ | ✓ | ✓ | ✓ | ✗拒(verification_failed) | ✗拒(verification_failed) |
| m04 | multihop | 能开 200 人旁听的版本，回放能存多久？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| m06 | multihop | 新用户免费试用的是哪个版本？这个版本能用分组讨论吗？ | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| m08 | multihop | 回放可以永久保存的版本怎么购买？ | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗拒(model_insufficient) | ✓ | ✗答错 |
| m09 | multihop | 最多 12 人同时上台的版本，能把回放下载成文件吗？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✗拒(verification_failed) | ✓ | ✗拒(verification_failed) | ✓ |
| m10 | multihop | 云端存储 200GB 的版本，试用期间存储空间有多大？ | ✓ | ✓ | ✓ | ✗拒(answer_gate) | ✓ | ✗拒(verification_failed) | ✗拒(verification_failed) | ✗拒(verification_failed) | ✓ |
| m11 | multihop | 旁听上限 50 人的版本，超过 7 天退款要扣多少手续费？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| m12 | multihop | 提供独立域名的版本最长能试用多少天？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✗拒(answer_gate) | ✓ | ✓ | ✗拒(verification_failed) | ✓ | ✓ |
| m13 | multihop | 不能下载回放的那个版本一年多少钱？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✓ | ✗答错 | ✗拒(verification_failed) | ✗拒(verification_failed) | ✗拒(verification_failed) | ✗拒(verification_failed) |
| m14 | multihop | 不能用分组讨论的版本，最多能有多少人旁听？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗拒(verification_failed) | ✓ | ✗拒(verification_failed) | ✗拒(verification_failed) | ✗拒(model_insufficient) | ✓ | ✗拒(verification_failed) |
| g01 | global | 专业版比个人版多了哪些能力？ | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✓ | ✓ | ✗答错 | ✓ | ✗答错 |
| g02 | global | 哪些功能只有专业版及以上才能用？ | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗答错 |
| g03 | global | 哪些情况客服不能直接处理，需要转给销售或客户成功经理？ | ✗答错 | ✗答错 | ✗答错 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| g04 | global | 三个版本的回放分别能存多久、能不能下载？ | ✗拒(retrieval_gate) | ✗拒(model_insufficient) | ✓ | ✗答错 | ✗答错 | ✗答错 | ✓ | ✓ | ✓ |
| g05 | global | 办理哪些业务需要等若干个工作日？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗答错 | ✗拒(answer_gate) | ✗答错 | ✗拒(answer_gate) | ✗拒(out_of_scope) | ✗拒(answer_gate) | ✗答错 |
| g06 | global | 账号在哪些情况下会被冻结或者降级？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✓ | ✗答错 | ✓ | ✓ | ✗答错 | ✗答错 | ✓ |
| g07 | global | 机构版和专业版主要有哪些区别？ | ✗拒(model_insufficient) | ✗拒(model_insufficient) | ✗答错 | ✓ | ✗答错 | ✗答错 | ✗答错 | ✗答错 | ✗答错 |
