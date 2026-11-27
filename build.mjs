// Generează panou.js din panou.html, ca workerul să poată importa pagina ca text.
import { readFileSync, writeFileSync } from "node:fs";
const html = readFileSync(new URL("./panou.html", import.meta.url), "utf8");
writeFileSync(new URL("./panou.js", import.meta.url), "// GENERAT din panou.html cu `node build.mjs`. Nu edita manual.\nexport default " + JSON.stringify(html) + ";\n");
console.log("panou.js generat (" + html.length + " caractere)");
