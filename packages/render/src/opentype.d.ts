// The subset of @shuding/opentype.js (the opentype.js fork Satori itself uses) that the
// renderer needs to measure text. The package ships no type declarations.
declare module '@shuding/opentype.js' {
  export interface Font {
    unitsPerEm: number;
    charToGlyphIndex(char: string): number;
    getAdvanceWidth(text: string, fontSize: number, options?: { kerning?: boolean }): number;
  }
  export function parse(buffer: ArrayBuffer): Font;
  const opentype: { parse: typeof parse };
  export default opentype;
}
