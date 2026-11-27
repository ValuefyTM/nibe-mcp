// Generează panou.js (pagina) și imagini.js (imaginile, în base64), ca workerul să le poată importa.
import { readFileSync, writeFileSync } from "node:fs";
const aici = (f) => new URL("./" + f, import.meta.url);
const html = readFileSync(aici("panou.html"), "utf8");
writeFileSync(aici("panou.js"), "// GENERAT din panou.html cu `node build.mjs`. Nu edita manual.\nexport default " + JSON.stringify(html) + ";\n");
const img = {};
for (const nume of ["casa.jpg", "casa-zi.jpg", "casa-iarna.jpg", "camera.jpg", "icon-180.png", "icon-192.png", "icon-512.png"]) img[nume] = readFileSync(aici("img/" + nume)).toString("base64");
writeFileSync(aici("imagini.js"), "// GENERAT din folderul img/ cu `node build.mjs`. Nu edita manual.\nexport default " + JSON.stringify(img) + ";\n");
console.log("panou.js: " + html.length + " caractere; imagini.js: " + Object.values(img).reduce((a, b) => a + b.length, 0) + " caractere");
