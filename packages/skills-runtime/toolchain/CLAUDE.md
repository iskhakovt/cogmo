<!-- Generated; do not edit. -->

# Cogmo skills

Cogmo's skill library. A branch deploys one skill: it changes that skill's files and nothing else.

## Layout

Each skill is a directory `skills/<name>/` holding only:

- `SKILL.md`: YAML frontmatter, then a body saying when to use the skill.
- `skill.py`: the entrypoint.
- `requirements.lock`: the lockfile, when the skill declares dependencies.
- `test_skill.py`: a pytest test for each example, and one for a failure.

Nothing else goes in it, so no `__init__.py`: a skill directory is no package. `test_skill.py` imports the skill by its module name, `from skill import run`, with `Input` and `Output` when it has them (`from skill import Input, Output, run`), never relatively.

Cogmo owns `pyproject.toml`, `uv.lock`, `CLAUDE.md`, `.gitignore` and `.cogmo/`, and replaces them on each release. They are read-only: a branch that changes one is refused.

## skill.py

```python
from pydantic import BaseModel

from cogmo_ctx import Ctx, SkillError


class Input(BaseModel):
    city: str


class Output(BaseModel):
    summary: str


async def run(inputs: Input, ctx: Ctx) -> Output: ...
```

- `Input` and `Output` are the skill's contract: register derives the tool's schemas from them.
- Raise `SkillError(kind, message)` for an expected failure, with `retryable=True` when a later attempt may succeed (an outage, a rate limit). Never catch an exception to return success: any other exception is a defect.
- Reach the outside only through `ctx`. Pass `ctx.run()["key"]` as the `Idempotency-Key` header of a write request, which `ctx.http` does not add itself: a destination that honours it acts once however often the call is retried. A skill that makes several writes appends to the key a fixed suffix of each one's own.

Register refuses a `skill.py` that breaks any of these:

- At most 1000 lines and 120000 characters.
- `run` bound once, as one undecorated `async def run` directly at module level, taking exactly two parameters, none `*args`, `**kwargs` or keyword-only. With an `Input` or `Output` class, annotate `inputs: Input` and `-> Output` by their bare names.
- No code built at run time: no `exec`, `eval`, `compile` or `__import__`, no `importlib.import_module`, and no `getattr` on an imported module by a computed name.
- Each `ctx.memory` and `ctx.files` call's effect declared. A literal URL's host is in `network.allow`, and a literal secret name in `secrets`.

## test_skill.py

Register checks `test_skill.py` as it checks `skill.py`: at most 1000 lines and 120000 characters, and the checks below. Besides what `skill.py` may import, the standard library, `pydantic`, `pydantic_core`, `cogmo_ctx` and the modules a declared dependency installs, it may import `pytest`, `pytest_asyncio` and `skill`. The frontmatter declares no test-only dependency, so a test mocks `ctx`. No suite reaches a real host, so a test that needs a real answer fails. Register also runs the suite, on CPython whatever the skill's tier, within 60 s: one that runs longer passes `.cogmo/verify` and is refused.

## SKILL.md frontmatter

`.cogmo/skill.schema.json` is its JSON Schema.

- `name` (required): a string matching `^[a-z][a-z0-9_-]*$`, 1 to 64 characters. The skill's directory, `skills/<name>/`.
- `description` (required): a string, 10 to 500 characters. The model reads it to choose the skill.
- `tier` (required): one of `wasm`, `container`. `wasm` runs in Pyodide and installs only pure-Python wheels.
- `isolation`: one of `subinterpreter`, `recycle`. Container tier only.
- `triggers`: a list of `manual`, `cron`, `event`; default `["manual"]`.
- `schedule`: a string. A cron expression; required with the `cron` trigger. The user is sent what each scheduled run returns, as text. A run that returns nothing, as `null`, an empty string or only empty fields, sends nothing.
- `inputs`: an object with `type`, `properties`, `required`. Only for a skill without an `Input` model, which is otherwise the one source.
- `outputs`: an object. Only for a skill without an `Output` model, which is otherwise the one source.
- `effects`: a list of effects; default `[]`. Every effect the code has, from the list below.
- `secrets`: a list; default `[]`. The names the code reads with `ctx.secrets.get`.
- `dependencies`: a list of strings matching `^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?==(?:[Vv])?(?:[0-9]+!)?[0-9]+(?:\.[0-9]+)*(?:[-_.]?(?:[Aa][Ll][Pp][Hh][Aa]|[Aa]|[Bb][Ee][Tt][Aa]|[Bb]|[Pp][Rr][Ee][Vv][Ii][Ee][Ww]|[Pp][Rr][Ee]|[Cc]|[Rr][Cc])[-_.]?[0-9]*)?(?:-[0-9]+|[-_.]?(?:[Pp][Oo][Ss][Tt]|[Rr][Ee][Vv]|[Rr])[-_.]?[0-9]*)?(?:[-_.]?(?:[Dd][Ee][Vv])[-_.]?[0-9]*)?(?:\+[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*)?$`; default `[]`. Direct dependencies, each pinned exactly.
- `network`: an object with `allow`. The hosts the skill may reach, through `ctx.http` or a container-tier skill's own HTTP client; none when absent. An entry admits ports 80 and 443; name another as `host:port`.
- `resources`: an object with `memory_mb`, `wall_clock_s`, `cpu_shares`.
- `cost_per_call_usd`: a number, at least 0; default `0`.
- `budget`: an object with `daily_usd`, `monthly_usd`, `per_invocation_usd_cap`.

Effects:

- `reads_memory`
- `writes_memory`
- `reads_user_data`
- `writes_user_data`
- `sends_email`
- `sends_message`
- `posts_public`
- `deletes_external`
- `financial`
- `reads_filesystem`
- `writes_filesystem`
- `spawns_subprocess`

## Dependencies

List each direct dependency as `name==version` under `dependencies`, and nothing else: Cogmo writes `requirements.lock` from that list before it runs the checks, and removes it when the list is empty. Never write or edit the file. Only wheels are installed, so a dependency with none for the image's Python is refused.

Skills share the runtime's pydantic: when a dependency needs it, also declare `pydantic==2.12.5`. Do not add a dependency to `pyproject.toml`: its packages are Cogmo's tools, not the skill's.

## Checks

Cogmo runs `uv run --locked --group dev .cogmo/verify` on the finished branch, with no network. It checks each skill changed since the commit the branch was cut from, in this order: the suppression rule below, ruff, `ruff format --check`, pyrefly and pytest. All must pass.

Before the checks Cogmo formats `skill.py` and `test_skill.py`, so write the code and leave its layout alone. It also undoes the change to a file left empty: one the branch started with returns to that version, any other is deleted. To delete or restore a file, empty it.

Fix a finding rather than suppress it. A suppression names its rule and covers one line: `# noqa: <code>` or `# ruff: ignore[<code>]` for ruff, `# pyrefly: ignore[<error>]` for pyrefly; pyrefly ignores `# type: ignore`. One that suppresses nothing, or names no rule the tool knows, is itself a finding. Register refuses a pragma that covers more (`# ruff: noqa`, `# ruff: file-ignore`, `# ruff: disable`, `# pyrefly: ignore-errors`), one that names no rule (`# noqa`, `# pyrefly: ignore`), the formatter's (`# fmt: off`, `# fmt: on`, `# fmt: skip`, `# yapf: disable`, `# yapf: enable`), and more than 100 in a file, and records each suppression in `skill.py` on the deploy for review.
