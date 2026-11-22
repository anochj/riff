// The rest of qrcode draws on a <canvas> element, which the sandbox doesn't have.
import QRCode from "qrcode";

export const create = QRCode.create;
export const toString = (text, options) => QRCode.toString(text, { type: "svg", ...options });
export default { create, toString };
