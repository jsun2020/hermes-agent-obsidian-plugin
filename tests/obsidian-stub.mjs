// The "obsidian" package ships types only; tests provide requestUrl themselves.
export const Platform = { isDesktop: true };

export function requestUrl(options) {
  return globalThis.__requestUrl(options);
}
