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

      packages = forAllSystems (system: {
        default = nixpkgs.legacyPackages.${system}.bun;
      });
    };
}
