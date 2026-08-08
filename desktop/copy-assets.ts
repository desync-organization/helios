import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";

const repositoryRoot = path.resolve(import.meta.dir, "..");
const rendererSource = path.join(repositoryRoot, "desktop", "renderer");
const rendererOutput = path.join(repositoryRoot, "dist-electron", "renderer");

await mkdir(rendererOutput, { recursive: true });
await Promise.all([
    copyFile(path.join(rendererSource, "index.html"), path.join(rendererOutput, "index.html")),
    copyFile(path.join(rendererSource, "styles.css"), path.join(rendererOutput, "styles.css")),
]);
