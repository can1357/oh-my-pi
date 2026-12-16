import { createRoot } from "react-dom/client";
import { App } from "./app";
import { configureLazyMath } from "./components/transcript/math";
import "./styles/tokens.css";
import "./styles/base.css";

configureLazyMath(() => import("katex").then(module => module.renderToString));

const root = document.getElementById("root");
if (!root) throw new Error("missing #root element");
createRoot(root).render(<App />);
