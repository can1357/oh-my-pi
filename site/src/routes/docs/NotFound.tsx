import { Link } from "react-router-dom";
import { Prose } from "../../components/docs/Prose";
import { Seo } from "../../components/Seo";
import { NOT_FOUND_DESCRIPTION, NOT_FOUND_TITLE } from "../../seo";

/** Guides users back into the docs when a route is missing. With
   `standalone`, frames the same body in page chrome for top-level
   unknown paths (which render outside the docs shell). */
export function NotFound({ standalone = false }: { standalone?: boolean }) {
	const body = (
		<Prose>
			<Seo title={NOT_FOUND_TITLE} description={NOT_FOUND_DESCRIPTION} path={null} noindex />
			<h1>Page not found</h1>
			{standalone ? (
				<p>
					We couldn&rsquo;t find that page. It may have moved, or the address may be incorrect. Start with{" "}
					<Link to="/">Home</Link> or the <Link to="/docs">Overview</Link>, or choose what you need:
				</p>
			) : (
				<p>
					We couldn&rsquo;t find this documentation page. It may have moved, or the address may be incorrect. Start
					with the <Link to="/docs">Overview</Link>, or choose what you need:
				</p>
			)}
			<ul>
				<li>
					<Link to="/docs/quickstart">Quickstart</Link> to install omp and run your first task.
				</li>
				<li>
					<Link to="/docs/settings">Settings</Link> to change how omp works.
				</li>
				<li>
					<Link to="/docs/slash">Slash commands</Link> for commands you can use during a session.
				</li>
				<li>
					<Link to="/docs/cli">CLI reference</Link> for terminal commands and options.
				</li>
			</ul>
		</Prose>
	);
	if (!standalone) return body;
	return (
		<div className="pt-24 pb-32">
			<div className="mx-auto max-w-[1280px] px-5 sm:px-8">
				<div className="max-w-[66ch]">{body}</div>
			</div>
		</div>
	);
}
