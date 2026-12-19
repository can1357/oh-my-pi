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
      forAllSystems = nixpkgs.lib.genAttrs [
        "aarch64-darwin"
        "aarch64-linux"
        "x86_64-darwin"
        "x86_64-linux"
      ];
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = (if system == "x86_64-darwin" then nixpkgs-darwin-x64 else nixpkgs).legacyPackages.${system};
          omp = pkgs.callPackage ./nix/release.nix { };
        in
        {
          inherit omp;
          default = omp;
        }
      );
      checks = forAllSystems (system: {
        inherit (self.packages.${system}) omp;
      });

      overlays.default = _final: previous: {
        omp = self.packages.${previous.stdenv.hostPlatform.system}.omp;
      };

      homeManagerModules.default = import ./nix/home-manager.nix { inherit self; };
      homeManagerModules.omp = self.homeManagerModules.default;
      nixosModules.default = import ./nix/nixos-module.nix { inherit self; };
      nixosModules.omp = self.nixosModules.default;
    };
}
