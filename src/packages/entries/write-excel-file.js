// The published entry points zip in Web Workers, which the sandbox doesn't have. This is the same
// code with the synchronous zip. Deep paths, because the package's exports map hides them.
import convert from "../../../node_modules/write-excel-file/modules/export/convertFileContentToUint8ArrayUniversal.js";
import { generateXlsxFileSync } from "../../../node_modules/write-excel-file/modules/export/writeXlsxFileUniversal.js";

export { getSheetData } from "write-excel-file/universal";

export default function writeExcelFile(...args) {
  return { toBlob: () => generateXlsxFileSync(args[0], args[1], args[2], convert) };
}
