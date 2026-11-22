// MathML only: the HTML output needs KaTeX's stylesheet and fonts, and `render` needs the page.
import katex from "katex";

export const ParseError = katex.ParseError;
export const version = katex.version;
export const renderToString = (tex, options) => katex.renderToString(tex, { ...options, output: "mathml" });
export default { renderToString, ParseError, version };
