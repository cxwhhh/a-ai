# 右栏网页浏览调用图

2026-12-28 · c805ad3 工作区 · 已实现。实线表示控制，虚线表示数据或反馈。

```mermaid
flowchart LR
  subgraph A["Stage I · 工作台"]
    Q[NewTabPage] --> T[RightWorkbench] --> V[BrowserPage]
  end
  subgraph B["Stage II · Node 服务"]
    R[POST /api/browser] --> G{用户与实例校验}
    G -->|允许| S[browserFrame]
    G -->|拒绝| E[错误响应]
  end
  subgraph C["Stage III · 隔离浏览"]
    P[Chromium 页面] --> F[loadResource]
    F --> H[fetchPublic]
    H -.-> P
    P -.-> J[JPEG 与导航状态]
  end
  V --> R
  S --> P
  J -.-> V
  classDef input fill:#F1F5F9,stroke:#475569,color:#334155
  classDef main fill:#EEF2FF,stroke:#4F46E5,color:#312E81
  classDef gate fill:#FFFBEB,stroke:#D97706,color:#78350F
  classDef run fill:#F0FDFA,stroke:#0D9488,color:#134E4A
  classDef output fill:#F5F3FF,stroke:#7C3AED,color:#4C1D95
  classDef risk fill:#FFF1F2,stroke:#E11D48,color:#881337
  class Q,T input
  class V,S main
  class R,G gate
  class P,F,H run
  class J output
  class E risk
  style A stroke-dasharray:5 3
  style B stroke-dasharray:5 3
  style C stroke-dasharray:5 3
```
