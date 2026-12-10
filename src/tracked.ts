export function isTracked(relPath: string, includePaths: string | undefined): boolean {
	if (!relPath.toLowerCase().endsWith(".md")) return false;
	const prefixes = (includePaths || "")
		.split(/[,\n]/)
		.map((p) => p.trim().replace(/^\/+|\/+$/g, ""))
		.filter(Boolean);
	return prefixes.length === 0 || prefixes.some((p) => relPath === p || relPath.startsWith(p + "/"));
}
