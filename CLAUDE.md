# digitalrf-help

## Memória e skills (MCP agent-core)
- Tarefa nova: chame `context_load` uma vez.
- Antes de decidir arquitetura ou regra de negócio: `memory_search`.
- Decisão fechada, convenção ou regra descoberta: `memory_save` (kind decision/fact/procedure). Se substitui algo antigo, passe `supersedes`.
- Procedimento que vai se repetir: `skill_save`. Antes de fazer algo recorrente: `skill_search`.
- Nunca salve senhas, tokens ou dados pessoais de clientes.
