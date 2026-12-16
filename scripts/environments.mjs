// Build environments of the extension. Each one matches one Mac app environment.
// Staging and local get their own folder, key (and so extension ID) and name suffix,
// so all three can be loaded in Chrome side by side. The Mac app allows only its own ID
// in its native host manifest (NativeHostRegistration in the Mac repo); keep the IDs in sync.
// Staging and local are only loaded unpacked, so nobody holds their private keys.
export const ENVIRONMENTS = {
  production: {
    out: 'dist',
    host: 'cz.janprasil.screenshotnote.bridge',
    id: 'ncpmdpnmhemklklkakeonmkhoclfngjk',
    // The production key stays in src/manifest.json.
    key: null,
    suffix: '',
  },
  staging: {
    out: 'dist-staging',
    host: 'cz.janprasil.screenshotnote.staging.bridge',
    id: 'ilnmfmmadipjopokdokijlfmopeghman',
    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA6pigFxh08jPsxHWpk25RaF3Oujesjc87VNE83//Fc+KYvyAb9jKTUNyYoi6ivTYv/POiJEP5VYDkvvnzEhAqT6HSQaPMFgQaOHnIyBs1xiUILeV1Jag3rVJnD1p5GGCdK/41PzosDgLzOMBiWbaKDeEKT8/+3f4kDYkLJbebyztvjLzxv3jH4i87bgHRsoJDCs2NLRGqHUOr45iYkrtvGOBU55BAH+Tamt05tAt/fbdMTzqGuyyZ9maoITS1gYMfJ71+tV9EzHNONlseCphe9Lmjy2S8AyOnxqgmq6TyVC1VhP/OjYZOuLC63txuQG6MrfWG8ykK8eHTwVB7TRy2EwIDAQAB',
    suffix: ' (Staging)',
  },
  local: {
    out: 'dist-local',
    host: 'cz.janprasil.screenshotnote.local.bridge',
    id: 'bihagocnkaofmhdkjhmdjflddhkkholb',
    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA3lGpaKyMT1YNAlCT0oeah7ZrQjETA+J2mx66jm8IXdSkOyw9rCREFYXQo6tA3PmILxCzLI+PVOYlZDRLUiIme2sOne5uAuV9PJ0mwO9/Y2ev3+U4x9i/A1kyyDS9LIGcCSqli/CeaGPd/iVcWy9yubbDA0s678hZj77uzlDjDQuM4WRnfmw7vUalZwxvdAdzDsg9ppefcTS5993M3LZH2JdLfEcQq0c/WG6QHwjmlY389tk7LtMgh14bOFXyoYHSsNhExaiutBkCkKOfp1Raa2y5kk6vF++nnqEyzeLlGtidUwVD3mrOOeOSdf6urQ7p4p6hwFlJuQ3cYFRUuzA6GwIDAQAB',
    suffix: ' (Local)',
  },
};
