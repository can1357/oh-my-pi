import { StrictMode } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import "./styles.css";
import { App } from "./App";

const root = document.getElementById("root")!;
const app = (
	<StrictMode>
		<BrowserRouter>
			<App />
		</BrowserRouter>
	</StrictMode>
);

/* Dev serves the bare template (no prerendered markup), so mount fresh;
   production hydrates the static HTML emitted by scripts/prerender.ts. */
if (import.meta.env.DEV) {
	createRoot(root).render(app);
} else {
	hydrateRoot(root, app);
}
