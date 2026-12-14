# Browser acceptance gates

The regression gates for the reader, the shelf and the OPDS browser. Each one
drives the **built** frontend (`web/dist`) in Edge, mocks the host bridge from
`fixtures.json`, and asserts what a person would see: page turns, gestures,
sheet layering, back navigation, the shape of a link.

```bash
npm run build:web                      # gates run the build, not the source
npm i -D playwright-core               # or point NODE_PATH at a dir that has it
npm run test:e2e                       # all of them
npm run test:e2e -- mobile shelf-back   # just these
node web/e2e/run.cjs --list            # what exists
```

The runner starts `vite preview` on 4173 if nothing is listening, and stops it
afterwards. Screenshots go to `shots/` (gitignored).

Notes that have cost time more than once:

- Address the app as `localhost`, not `127.0.0.1` — vite listens on IPv6 only.
- Launch with `channel: 'msedge'` and `args: ['--no-proxy-server']`.
- Mock through `addInitScript`; never patch `dist/index.html`.
- Do not use `page.reload()` to simulate a restart: it also clears whatever the
  mock was holding in memory, which is exactly the state under test.
- Playwright's `click()` scrolls the target into view first. When the gate is
  about scroll position, click by coordinates or programmatically.

Device gates (real Android WebView, `adb forward`, CDP) are deliberately not
here — see `docs/troubleshooting.md`.
