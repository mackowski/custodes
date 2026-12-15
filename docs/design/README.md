# Design boards

The boards behind the Custodes knowledge-share talk: the agents as creatures, how they work together,
the threat model, the life of a community PR and the defences against prompt injection.

> **Target design, as of 2026-12-15.** These boards draw the design we are building towards, not
> everything that runs today. For example, they show Jev calling through AI Gateway and the supervisor
> judging every agent. Where a board and the code disagree, the code is right; the current state is in
> [architecture/data-flow.md](../architecture/data-flow.md) and
> [architecture/security-controls.md](../architecture/security-controls.md).

## Files

- `boards/*.dc.html` are the source: HTML and SVG exported from the design canvas, one file per board.
  Each opens in a browser on its own. They are kept byte for byte as exported, so `.prettierignore`
  skips them.
- `png/*.png` are rendered from the boards by `render.sh` (headless Chrome, at the size each board
  declares). `Mark.dc.html` is a component that only the canvas sizes, so it has no PNG; `Logo` shows it.

To update: export the changed boards from the canvas into `boards/`, run `docs/design/render.sh`
(`SCALE=2` for sharper slides), and commit both.

## The talk, in order

1. **Opening**: who watches the watchers. ![Opening](png/Opening.png)
2. **Design principles**: eight rules behind every board that follows.
   ![Design principles](png/DesignPrinciples.png)
3. **Meet the custodes**: the agents and the Warden. ![Meet the custodes](png/Main.png)
4. **How to read a creature**: the visual language. ![Legend](png/Legend.png)
5. **Architecture**: how they work together. ![Architecture](png/Architecture.png)
6. **Agentic design patterns**: the patterns Custodes is built from.
   ![Agentic design patterns](png/AgentPatterns.png)
7. **Inside cheatsheet-review**: the multi-model review. ![Inside cheatsheet-review](png/CheatsheetInside.png)
8. **The life of a community PR**: from pr-gate to review. ![The life of a community PR](png/Handover.png)
9. **Layered defence**: every security layer. ![Layered defence](png/Security.png)
10. **Threat model DFD**: data flows, trust boundaries and controls. ![Threat model DFD](png/ThreatDFD.png)
11. **Prompt injection onion**: no single wall. ![Prompt injection onion](png/InjectionOnion.png)

Also here: **Hatching soon** (planned agents, [png](png/Planned.png)), **Logo** ([png](png/Logo.png)),
**Banner** ([png](png/Banner.png)) and **Words we use**, a backup glossary ([png](png/Glossary.png)).

## Sources for the patterns board

The tags on the Agentic design patterns board link to these pages (links do not work in the PNG):

- Anthropic, [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)
- Anthropic, [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
- Anthropic, [Claude Code sandboxing](https://www.anthropic.com/engineering/claude-code-sandboxing)
- Anthropic, [Building agents with the Claude Agent SDK](https://claude.com/blog/building-agents-with-the-claude-agent-sdk)
- OpenAI, [A practical guide to building agents](https://cdn.openai.com/business-guides-and-resources/a-practical-guide-to-building-agents.pdf)
- Google Cloud, [Choose a design pattern for your agentic AI system](https://docs.cloud.google.com/architecture/choose-design-pattern-agentic-ai-system)
- Microsoft, [AI agent orchestration patterns](https://learn.microsoft.com/en-us/azure/architecture/ai-ml/guide/ai-agent-design-patterns)
- Microsoft, [Safe rollout for online endpoints](https://learn.microsoft.com/en-us/azure/machine-learning/how-to-safely-rollout-online-endpoints) (shadow traffic)
- Microsoft, [Task adherence](https://learn.microsoft.com/azure/foundry/guardrails/task-adherence)
- Microsoft, [Prompt Shields and spotlighting](https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/content-filter-prompt-shields)
- Microsoft, [Entra Agent ID](https://learn.microsoft.com/en-us/entra/agent-id/what-is-microsoft-entra-agent-id)
- Meta, [LlamaFirewall](https://ai.meta.com/research/publications/llamafirewall-an-open-source-guardrail-system-for-building-secure-ai-agents/)
- Gartner, [Guardian agents](https://www.gartner.com/en/newsroom/press-releases/2025-06-11-gartner-predicts-that-guardian-agents-will-capture-10-15-percent-of-the-agentic-ai-market-by-2030)
- OWASP, [Agentic AI: Threats and Mitigations](https://genai.owasp.org/resource/agentic-ai-threats-and-mitigations)
- Chen et al., [FrugalGPT](https://arxiv.org/abs/2305.05176) (model cascade)
- Shinn et al., [Reflexion](https://arxiv.org/abs/2303.11366)
