# dsh-awareness

Background meta-awareness / self-observation plugin for DeepSeek Harness (DSH). Periodically observes active sessions against configurable awareness criteria (`awareness.default.md`) and exposes the `awareness` tool.

## Install

```bash
git clone https://github.com/sch246/dsh-awareness.git
dsh plugin --profile web add link:/path/to/dsh-awareness
```

Set `DSH_ENGINE=/path/to/deepseek-harness` when running unit tests (`npm test`).
