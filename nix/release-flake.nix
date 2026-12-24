# Published as flake.nix on the nix-release branch.
{
  description = "Prebuilt OMP coding agent";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    nixpkgs-darwin-x64.url = "github:NixOS/nixpkgs/nixpkgs-26.05-darwin";
  };

  outputs =
    {
      self,
      nixpkgs,
      nixpkgs-darwin-x64,
    }:
    let
      systems = [
        "aarch64-darwin"
        "aarch64-linux"
        "x86_64-darwin"
        "x86_64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      pkgsFor =
        system:
        (if system == "x86_64-darwin" then nixpkgs-darwin-x64 else nixpkgs).legacyPackages.${system};
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          omp = pkgs.callPackage ./nix/release.nix { };
        in
        {
          inherit omp;
          default = omp;
        }
      );

      apps = forAllSystems (system: {
        default = {
          type = "app";
          program = "${self.packages.${system}.default}/bin/omp";
          meta.description = "Run OMP";
        };
        omp = self.apps.${system}.default;
      });

      checks = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
          homeManagerEvaluation = pkgs.lib.evalModules {
            specialArgs = { inherit pkgs; };
            modules = [
              {
                options.home.packages = pkgs.lib.mkOption {
                  type = pkgs.lib.types.listOf pkgs.lib.types.package;
                  default = [ ];
                };
                options.home.activation = pkgs.lib.mkOption {
                  type = pkgs.lib.types.attrsOf pkgs.lib.types.anything;
                  default = { };
                };
              }
              self.homeManagerModules.default
              {
                programs.omp.enable = true;
                programs.omp.settings.startup.quiet = true;
              }
            ];
          };
          nixosEvaluation = pkgs.lib.evalModules {
            specialArgs = { inherit pkgs; };
            modules = [
              {
                options.environment.systemPackages = pkgs.lib.mkOption {
                  type = pkgs.lib.types.listOf pkgs.lib.types.package;
                  default = [ ];
                };
              }
              self.nixosModules.default
              { programs.omp.enable = true; }
            ];
          };
          modulesEvaluate =
            assert builtins.elem self.packages.${system}.default homeManagerEvaluation.config.home.packages;
            assert homeManagerEvaluation.config.home.activation ? ompConfig;
            assert builtins.elem self.packages.${system}.default
              nixosEvaluation.config.environment.systemPackages;
            pkgs.runCommand "omp-module-evaluation" { } "touch $out";
        in
        {
          modules = modulesEvaluate;
          omp = self.packages.${system}.default;
        }
      );

      overlays.default = _final: previous: {
        omp = self.packages.${previous.stdenv.hostPlatform.system}.default;
      };

      homeManagerModules.default = import ./nix/home-manager.nix { inherit self; };
      homeManagerModules.omp = self.homeManagerModules.default;
      nixosModules.default = import ./nix/nixos-module.nix { inherit self; };
      nixosModules.omp = self.nixosModules.default;
    };
}
