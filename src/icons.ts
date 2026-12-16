// The server's icon is getclean's mark. The pictures lie in assets/icons, and scripts/derive.ts brings them into the code.
import generated from "./generated/icons.json" with { type: "json" };

/** An icon as the protocol describes one. */
export interface Icon { src: string; mimeType: string; sizes: string[]; theme?: "light" | "dark" }

interface Picture { file: string; type: string; sizes?: string[]; theme?: string; base64: string }
const pictures = generated as { icons: Picture[]; favicon: Picture };

/** Where a door serves the icon's pictures, and the picture that a browser asks a site for. */
export const ICONS_PATH = "/icons/";
export const FAVICON_PATH = "/favicon.ico";

const described = (picture: Picture, src: string): Icon => ({
  src,
  mimeType: picture.type,
  sizes: picture.sizes ?? [],
  ...(picture.theme === "light" || picture.theme === "dark" ? { theme: picture.theme } : {}),
});

/** The icon inside an answer: each picture as a data address, so that a host has nothing to fetch. The same on both doors. */
export const embeddedIcons = (): Icon[] => pictures.icons.map(picture => described(picture, `data:${picture.type};base64,${picture.base64}`));

/** The same icon by its addresses at a door, for a place that takes an https address alone. */
export const linkedIcons = (origin: string): Icon[] => pictures.icons.map(picture => described(picture, `${origin}${ICONS_PATH}${picture.file}`));

/** The picture that a door serves at a path, if it serves one there. */
export function pictureAt(path: string): { type: string; bytes: Uint8Array } | undefined {
  const picture = path === FAVICON_PATH ? pictures.favicon : path.startsWith(ICONS_PATH) ? pictures.icons.find(one => one.file === path.slice(ICONS_PATH.length)) : undefined;
  return picture && { type: picture.type, bytes: Buffer.from(picture.base64, "base64") };
}
