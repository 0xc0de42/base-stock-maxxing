# Project conventions

## Primary principle

Prioritize maintainability. Prefer explicit, readable code with clear ownership
and predictable behavior. Choose abstractions that clarify existing responsibilities;
avoid speculative frameworks and unnecessary indirection.

These instructions describe development conventions. Keep system design decisions,
API endpoint definitions, caching policies, and deployment topology in architecture
documentation under `docs/architecture/`.

## Types and error handling

- Use TypeScript for new application code and tooling. Keep strict type checking
  enabled and preserve the repository's runtime and module conventions.
- Model valid states explicitly. Prefer discriminated unions over combinations of
  flags and optional fields that allow contradictory states.
- Handle union variants exhaustively so adding a case exposes missing handlers
  during type checking.
- Use `Option<T>` for meaningful absence and `Result<T, E>` for operations that can
  fail. Use the project's common implementation consistently; do not introduce
  competing representations in individual features.
- Represent expected failures as typed errors with stable codes. Do not use
  exceptions for validation failures, unavailable data, or other expected outcomes.
- Catch exceptions from external libraries and I/O at adapter boundaries and
  translate them into typed results. Preserve useful diagnostic context without
  exposing secrets or internal details to users.
- Do not hide unexpected failures with empty catches or success-shaped defaults.
  Retain a top-level handler for unexpected defects.
- Treat external inputs as `unknown` until validated at runtime. Type assertions
  are not validation. Avoid `any`, unsafe unwraps, non-null assertions, and compiler
  suppressions; document narrowly scoped exceptions when unavoidable.
- Distinguish missing or unavailable values from valid zero values. Represent
  partial results explicitly rather than fabricating complete data.

## Modules and abstraction boundaries

- Keep files and modules small and focused on one coherent responsibility. Split
  by responsibility rather than enforcing an arbitrary line count.
- Give modules explicit, typed public interfaces. Depend on those interfaces
  instead of reaching into implementation details.
- Keep business rules separate from HTTP handlers, React components, and external
  service adapters. Prefer pure functions where practical.
- The backend owns upstream fetching, query processing, aggregation, and caching.
  Expose the processed data through a clear, validated API contract.
- The frontend owns presentation, interaction state, and wallet interaction. Keep
  upstream aggregation and backend implementation details out of UI components.
- Shared code should contain genuinely shared contracts or pure domain logic.
  Keep it independent of frontend and backend runtime concerns; avoid a catch-all
  utilities module.
- Treat these boundaries as the direction for incremental refactoring. Existing
  mixed responsibilities do not justify adding further coupling.

## Claude Code and Codex responsibilities

- Claude Code owns UI development: components, layout, styling, design tokens,
  and visual refactors. UI changes must fit the existing webpage's design and
  component conventions.
- Codex owns networking and its integration across the frontend and backend:
  shared contracts, HTTP clients and handlers, WebSocket connections and
  subscriptions, data hooks, adapters, aggregation, caching, and related tests.
- Codex must not create, edit, move, or delete UI components, or change their
  markup, styling, or visual behavior. This applies even when a component also
  contains networking logic; Claude Code must perform the component-side changes.
- Coordinate integration through explicit typed interfaces. Codex may implement
  non-visual frontend data modules and hooks; provide Claude Code with the props,
  hook interfaces, and loading/error states that components need to consume.
  Component wiring remains Claude Code's responsibility.
- Once Claude Code finishes UI work, Codex inspects the changes and runs relevant
  integration checks. Review design consistency, contract usage, and loading,
  partial-data, error, and wallet states. Report UI findings for Claude Code to
  fix rather than modifying the components directly.
- If Claude Code is unavailable, document the required UI changes and continue
  independent networking/backend work. Do not substitute Codex UI edits or claim
  the component integration is complete.

## Refactoring and design preservation

- Do not commit implementation plans to the repository. Keep plans in the
  working conversation or other explicitly requested planning artifacts.
- Preserve the existing visual design and user-visible behavior during refactoring
  unless a change is explicitly requested.
- Preserve existing transaction validation, account/network checks, and user
  review safeguards when moving responsibilities between layers.
- Work in reviewable feature slices. Keep unrelated changes out of a refactor and
  preserve other work already present in the workspace.
- Update affected callers, tests, and documentation together. Remove obsolete
  implementations once their replacements are integrated and verified.

## Verification and completion

- Run type checking, configured lint checks, and existing tests relevant to the
  change. Use the current package scripts and documented workflows; do not assume
  a check exists or claim that an unrun check passed.
- Add meaningful tests for new or changed business rules, expected failure cases,
  and API contracts, including runtime validation and partial results where relevant.
- Include a regression test for bug fixes when feasible.
- Test observable behavior and contracts rather than private implementation
  details. Do not add tests that merely reproduce the implementation.
- Visually check affected UI flows for frontend refactors, including relevant
  desktop and mobile states. Use current baselines; historical screenshots alone
  do not establish that today's design is preserved.
- Scale verification to the change. Documentation-only edits do not require the
  application test suite; broader behavioral changes require broader checks.
- Report what changed, what was verified, and any remaining limitations or blocked
  checks. Do not present incomplete validation as a completed check.
