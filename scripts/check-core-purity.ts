import { readdir, readFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CORE_DIR = join(REPO_ROOT, "src", "core");

interface Violation {
	file: string;
	line: number;
	message: string;
}

function displayPath(path: string): string {
	const rel = relative(process.cwd(), path);
	return (rel || path).split(sep).join("/");
}

async function listTypeScriptFiles(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	const files: string[] = [];
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...(await listTypeScriptFiles(path)));
		else if (entry.isFile() && extname(entry.name) === ".ts") files.push(path);
	}
	return files.sort();
}

function moduleViolation(specifier: string, file: string, coreDir: string): string | null {
	const normalized = specifier.replace(/\\/g, "/");
	if (normalized.startsWith("node:")) return `forbidden Node import from "${specifier}"`;
	if (normalized === "@oh-my-pi" || normalized.startsWith("@oh-my-pi/")) {
		return `forbidden @oh-my-pi import from "${specifier}"`;
	}
	if (normalized === "adapters" || normalized.startsWith("adapters/")) {
		return `forbidden adapter import from "${specifier}"`;
	}
	if (isAbsolute(specifier)) return `absolute import is not allowed: "${specifier}"`;
	if (specifier.startsWith(".")) {
		const target = resolve(dirname(file), specifier);
		const rel = relative(coreDir, target);
		const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
		if (outside) return `relative import escapes src/core: "${specifier}"`;
	}
	return null;
}

const GLOBAL_OBJECTS = new Set(["globalThis", "global", "self", "window"]);

function isProcessPropertyName(node: ts.Identifier, parent: ts.Node | undefined): boolean {
	if (!parent) return false;
	if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
		return !(ts.isIdentifier(parent.expression) && GLOBAL_OBJECTS.has(parent.expression.text));
	}
	return (
		(ts.isPropertyAssignment(parent) && parent.name === node) ||
		(ts.isPropertySignature(parent) && parent.name === node) ||
		(ts.isMethodSignature(parent) && parent.name === node) ||
		(ts.isMethodDeclaration(parent) && parent.name === node) ||
		(ts.isEnumMember(parent) && parent.name === node) ||
		(ts.isPropertyDeclaration(parent) && parent.name === node) ||
		(ts.isGetAccessorDeclaration(parent) && parent.name === node) ||
		(ts.isSetAccessorDeclaration(parent) && parent.name === node) ||
		(ts.isQualifiedName(parent) && parent.right === node) ||
		(ts.isBindingElement(parent) && parent.propertyName === node) ||
		(ts.isLabeledStatement(parent) && parent.label === node) ||
		(ts.isBreakOrContinueStatement(parent) && parent.label === node)
	);
}

function staticModuleSpecifier(expression: ts.Expression): string | null {
	if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) return expression.text;
	return null;
}

function scanSource(file: string, text: string, coreDir: string): Violation[] {
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const violations: Violation[] = [];
	const report = (node: ts.Node, message: string): void => {
		const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
		violations.push({ file: displayPath(file), line, message });
	};
	const checkSpecifier = (node: ts.Node, specifier: string): void => {
		const message = moduleViolation(specifier, file, coreDir);
		if (message) report(node, message);
	};

	const visit = (node: ts.Node, parent?: ts.Node): void => {
		if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
			checkSpecifier(node, node.moduleSpecifier.text);
		} else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
			checkSpecifier(node, node.moduleSpecifier.text);
		} else if (
			ts.isImportEqualsDeclaration(node) &&
			ts.isExternalModuleReference(node.moduleReference) &&
			node.moduleReference.expression &&
			ts.isStringLiteral(node.moduleReference.expression)
		) {
			checkSpecifier(node, node.moduleReference.expression.text);
		} else if (
			ts.isImportTypeNode(node) &&
			ts.isLiteralTypeNode(node.argument) &&
			ts.isStringLiteral(node.argument.literal)
		) {
			checkSpecifier(node, node.argument.literal.text);
		} else if (ts.isCallExpression(node)) {
			const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
			const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
			const argument = node.arguments[0];
			if ((isDynamicImport || isRequire) && argument) {
				const specifier = staticModuleSpecifier(argument);
				if (specifier !== null) {
					checkSpecifier(node, specifier);
				} else if (ts.isTemplateExpression(argument)) {
					report(node, "unverifiable dynamic module specifier");
				}
			}
		} else if (
			ts.isElementAccessExpression(node) &&
			ts.isIdentifier(node.expression) &&
			GLOBAL_OBJECTS.has(node.expression.text) &&
			ts.isStringLiteral(node.argumentExpression) &&
			node.argumentExpression.text === "process"
		) {
			report(node, "process global reference");
		}
		if (ts.isIdentifier(node) && node.text === "process" && !isProcessPropertyName(node, parent)) {
			report(node, "process global reference");
		}
		ts.forEachChild(node, (child) => visit(child, node));
	};

	visit(source);
	return violations;
}

async function main(): Promise<void> {
	const coreDir = resolve(process.argv[2] ?? DEFAULT_CORE_DIR);
	let files: string[];
	try {
		files = await listTypeScriptFiles(coreDir);
	} catch (error) {
		process.stderr.write(`core purity: cannot scan ${displayPath(coreDir)}: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
		return;
	}
	const violations: Violation[] = [];
	for (const file of files) {
		violations.push(...scanSource(file, await readFile(file, "utf8"), coreDir));
	}
	violations.sort(
		(left, right) =>
			left.file.localeCompare(right.file) || left.line - right.line || left.message.localeCompare(right.message),
	);
	if (violations.length === 0) {
		process.stdout.write(`core purity: clean (${files.length} files)\n`);
		return;
	}
	for (const violation of violations) {
		process.stderr.write(`${violation.file}:${violation.line}: ${violation.message}\n`);
	}
	process.stderr.write(`core purity: ${violations.length} violation(s)\n`);
	process.exitCode = 1;
}

await main();
