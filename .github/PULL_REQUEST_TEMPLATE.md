## Summary
- What changed and why?

## Related Issue
Closes #

## Verification
- [ ] `pnpm test` passes
- [ ] `pnpm build` succeeds (`tsc --noEmit && vite build`)
- [ ] `cd src-tauri && cargo test --lib` passes
- [ ] `cd src-tauri && cargo clippy --all-targets -- -D warnings` passes with zero warnings
- [ ] Manually tested in `pnpm tauri dev` (if UI or driver behavior changed)
