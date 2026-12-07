# Code-Y macOS Packaging (`Code-Y.app` and `Code-Y.dmg`)

Builds an Apple Silicon (`arm64`) VSCodium distribution using Open VSX (`https://open-vsx.org/vscode/gallery`) with the Code-Y extension preinstalled inside `Code-Y.app/Contents/Resources/app/extensions/code-y`.

## Build

```bash
./packaging/build-mac.sh
```

Outputs in `packaging/dist/`:
- `Code-Y.app`
- `Code-Y.dmg`
- `Code-Y.dmg.sha256`
- `code-y.vsix`
- `code-y.vsix.sha256`
- `SIGNING_STATUS` (`SIGNED_NOTARIZED` or `UNSIGNED`)

What `build-mac.sh` does:
1. Generates `code-y-logo.png` and runs `npm run typecheck`, `npm run build`, `npm test`, and `vsce package` in `extension/`.
2. Downloads, caches, and verifies the SHA-256 of `VSCodium-darwin-arm64-<version>.zip` in `packaging/.cache/`.
3. Extracts `VSCodium.app` as `Code-Y.app` and generates `Code-Y.icns`.
4. Rebrands `Contents/Info.plist` (`Code-Y`, `com.codey.ide`) and `Contents/Resources/app/product.json` (`dataFolderName: ".code-y"`, Open VSX gallery verified).
5. Unpacks the built `.vsix` into `Contents/Resources/app/extensions/code-y/` and asserts the version matches `extension/package.json`.
6. Signs with Hardened Runtime (`packaging/entitlements.mac.plist`), notarizes, and staples if `APPLE_CERT_P12`, `APPLE_CERT_PASSWORD`, `APPLE_ID`, `APPLE_TEAM_ID`, and `APPLE_APP_PASSWORD` are set; otherwise builds ad-hoc unsigned.
7. Creates compressed `Code-Y.dmg` with an `/Applications` link and writes `Code-Y.dmg.sha256`.
