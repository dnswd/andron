{
  description = "andron — standalone multi-agent discussion harness";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "aarch64-darwin"
        "x86_64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          lib = nixpkgs.lib;
          version = "0.1.0";

          # Vendored, fully resolved node_modules. `--cpu="*" --os="*"` forces
          # every platform variant of the optional native addons into the tree,
          # so the fixed-output hash is identical across build hosts.
          nodeModules = pkgs.stdenvNoCC.mkDerivation {
            pname = "andron-node-modules";
            inherit version;

            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./package.json
                ./bun.lock
              ];
            };

            impureEnvVars = lib.fetchers.proxyImpureEnvVars ++ [
              "GIT_PROXY_COMMAND"
              "SOCKS_SERVER"
            ];

            nativeBuildInputs = [
              pkgs.bun
              pkgs.writableTmpDirAsHomeHook
            ];

            dontConfigure = true;

            buildPhase = ''
              runHook preBuild
              export BUN_INSTALL_CACHE_DIR=$(mktemp -d)
              bun install \
                --cpu="*" \
                --os="*" \
                --frozen-lockfile \
                --ignore-scripts \
                --no-progress
              runHook postBuild
            '';

            installPhase = ''
              runHook preInstall
              mkdir -p $out
              find . -type d -name node_modules -exec cp -R --parents {} $out \;
              runHook postInstall
            '';

            # Keeping store paths out of the FOD output keeps the hash stable.
            dontFixup = true;

            outputHash = "sha256-OyZqgncTHCv8Yx6i1238AomR/zNrtnWr0ElDIt/M/5k=";
            outputHashAlgo = "sha256";
            outputHashMode = "recursive";
          };

          andron = pkgs.stdenvNoCC.mkDerivation {
            pname = "andron";
            inherit version;

            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./src
                ./package.json
              ];
            };

            nativeBuildInputs = [ pkgs.makeBinaryWrapper ];

            dontConfigure = true;
            dontBuild = true;

            installPhase = ''
              runHook preInstall
              mkdir -p $out/lib/andron $out/bin
              cp -r src $out/lib/andron/src
              cp -r ${nodeModules}/node_modules $out/lib/andron/node_modules
              cp package.json $out/lib/andron/package.json
              makeBinaryWrapper ${pkgs.bun}/bin/bun $out/bin/andron \
                --argv0 andron \
                --add-flags "$out/lib/andron/src/index.ts"
              runHook postInstall
            '';
          };
        in
        {
          default = andron;
          andron = andron;
        }
      );

      apps = forAllSystems (
        system:
        {
          default = {
            type = "app";
            program = "${self.packages.${system}.andron}/bin/andron";
          };
        }
      );

      devShells = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            packages = [ pkgs.bun ];
            shellHook = ''
              echo "andron devshell · bun $(bun --version)"
              if [ ! -d node_modules ]; then
                echo "dependencies missing: run 'bun install'"
              fi
            '';
          };
        }
      );
    };
}
