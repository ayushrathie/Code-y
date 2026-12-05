# Code-Y Phase 2 Packaging (`Code-Y.app` & `.dmg`)

Builds a branded Apple Silicon (`arm64`) VSCodium distribution with the Code-Y extension preinstalled inside `Code-Y.app/Contents/Resources/app/extensions/code-y`.

## Build

```bash
./packaging/build-mac.sh
```

Outputs:
- `packaging/dist/Code-Y.app`
- `packaging/dist/Code-Y-0.1.0-arm64.dmg`

What `build-mac.sh` does:
1. Runs `npm run typecheck`, `npm run build`, `npm test`, and packages `extension/code-y-0.1.0.vsix`.
2. Downloads and caches `VSCodium-darwin-arm64-<version>.zip` in `packaging/.cache/`.
3. Extracts `VSCodium.app` as `Code-Y.app` and generates a custom `Code-Y.icns` icon.
4. Rebrands `Contents/Info.plist` (`Code-Y`, `com.codey.ide`) and `Contents/Resources/app/product.json` (`dataFolderName: ".code-y"`).
5. Extracts the extension into `Contents/Resources/app/extensions/code-y/`.
6. Ad-hoc signs `Code-Y.app` for Apple Silicon and creates a compressed `.dmg` with an `/Applications` drag-install link.
