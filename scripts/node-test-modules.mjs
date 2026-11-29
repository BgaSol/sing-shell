// Node UI tests share the production modules without changing Vite's import style.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
export const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString("base64")}`;
const source = (name) => readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8");
export const data = moduleUrl(source("node-region-data"));
export const region = moduleUrl(source("node-region").replaceAll('"./node-region-data"', JSON.stringify(data)));
export const dom = moduleUrl(source("dom"));
export const model = moduleUrl(source("node-model").replace('"./node-region"', JSON.stringify(region)));
export const presentation = moduleUrl(source("node-presentation")
  .replace('"./dom"', JSON.stringify(dom)).replace('"./node-region"', JSON.stringify(region)));
