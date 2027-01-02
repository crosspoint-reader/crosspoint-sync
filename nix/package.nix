{ pkgs, lib }:

with pkgs;
let
  plugin = "@sosweetham/tauri-plugin-system-components-api";

  # The web app never calls this iPhone plugin, and its git source would have to be built first.
  emptyPlugin = runCommand "empty-plugin" { } ''
    mkdir $out
    echo '{ "name": "${plugin}", "version": "0.0.0" }' > $out/package.json
    echo 'module.exports = {}' > $out/index.js
  '';

  # The CrossPoint Sync app's web build, served at /app/.
  web = buildNpmPackage {
    pname = "crosspoint-sync-web";
    version = "git";
    src = ../app;

    npmDeps = importNpmLock {
      npmRoot = ../app;
      packageSourceOverrides."node_modules/${plugin}" = emptyPlugin;
    };

    npmConfigHook = importNpmLock.npmConfigHook;

    # npm links the empty plugin, but Vite only reads its exports from a copy.
    preBuild = ''
      rm node_modules/${plugin}
      cp -r ${emptyPlugin} node_modules/${plugin}
    '';

    installPhase = ''
      runHook preInstall
      cp -r dist $out
      runHook postInstall
    '';
  };
in
buildNpmPackage {
  pname = "crosspoint-sync";
  version = "git";
  src = ../.;

  npmDeps = importNpmLock {
    npmRoot = ../.;
  };

  npmConfigHook = importNpmLock.npmConfigHook;

  buildPhase = ''
    npm run build
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p $out/lib $out/bin
    cp -r package.json dist node_modules assets migrations $out/lib/
    makeWrapper ${lib.getExe nodejs} $out/bin/crosspoint-sync \
      --add-flags "$out/lib/dist/index.js" \
      --set-default WEB_APP_DIR ${web}
    runHook postInstall
  '';

  nativeBuildInputs = [ pkgs.makeWrapper ];

  meta = {
    description = "Reading progress sync, stats and highlights for any KOSync-compatible e-reader";
    homepage = "https://github.com/crosspoint-reader/crosspoint-sync";
    mainProgram = "crosspoint-sync";
  };
}
