import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";

/** Identity stamped over Bun's into a Windows executable; fields follow Bun's `compile.windows` options. */
export interface WindowsBranding {
	/** Base name for `InternalName` and `OriginalFilename` (`.exe` appended), replacing Bun's `bun`/`bun.exe`. */
	readonly name: string;
	/** `.ico` file replacing Bun's application icon. */
	readonly icon: string;
	/** `ProductName`. */
	readonly title: string;
	/** `CompanyName`. */
	readonly publisher: string;
	/** Dotted numeric `FileVersion`/`ProductVersion`; missing parts become zero. */
	readonly version: string;
	/** `FileDescription`, which Task Manager shows as the process name. */
	readonly description: string;
	/** `LegalCopyright`. */
	readonly copyright: string;
}

/**
 * Replaces Bun's icon and version resources in a compiled Windows executable, in place.
 *
 * Bun applies `compile.windows` only when compiling on a Windows host and silently skips it
 * when cross-compiling, which is how release binaries are built; this edits the PE on any host.
 * Run it before Authenticode signing: the rewrite invalidates any signature.
 *
 * @throws if the executable does not end in Bun's payload section, or lacks the icon group or
 * version resource Bun's runtime ships with.
 */
export async function brandWindowsExecutable(exePath: string, branding: WindowsBranding): Promise<void> {
	const { image, payload } = detachPayload(new Uint8Array(await Bun.file(exePath).arrayBuffer()));
	const exe = NtExecutable.from(image);
	const resources = NtExecutableResource.from(exe);

	const [group] = Resource.IconGroupEntry.fromEntries(resources.entries);
	if (!group) throw new Error(`${exePath} has no icon group to replace`);
	const icons = Data.IconFile.from(await Bun.file(branding.icon).arrayBuffer()).icons.map(icon => icon.data);
	Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, icons);

	const [info] = Resource.VersionInfo.fromEntries(resources.entries);
	if (!info) throw new Error(`${exePath} has no version resource to replace`);
	for (const language of info.getAllLanguagesForStringValues()) {
		info.setStringValues(language, {
			ProductName: branding.title,
			CompanyName: branding.publisher,
			FileDescription: branding.description,
			LegalCopyright: branding.copyright,
			InternalName: branding.name,
			OriginalFilename: `${branding.name}.exe`,
		});
	}
	info.setFileVersion(branding.version);
	info.setProductVersion(branding.version);
	info.outputToResourceEntries(resources.entries);

	resources.outputResource(exe);
	await Bun.write(exePath, attachPayload(new Uint8Array(exe.generate()), payload));
}

/**
 * Section Bun appends after `.reloc` to hold the standalone module graph. resedit refuses to
 * edit resources while any section other than `.reloc` follows `.rsrc`, so it is split off
 * around the edit; Bun's runtime finds it by name, so it may land at a new address.
 */
const PAYLOAD_SECTION = ".bun";
const SECTION_HEADER_SIZE = 40;

/** Bun's payload section: its raw section header and data. */
interface PayloadSection {
	readonly header: Uint8Array;
	readonly data: Uint8Array;
}

/** PE header fields that adding or removing the final section rewrites. */
interface PeHeaders {
	readonly view: DataView;
	readonly sectionCount: number;
	/** Offset of `FileHeader.NumberOfSections`. */
	readonly sectionCountAt: number;
	/** Offset of `OptionalHeader.SizeOfImage`. */
	readonly imageSizeAt: number;
	/** Offset of the final section header. */
	readonly lastSectionAt: number;
	readonly sectionAlignment: number;
	readonly fileAlignment: number;
}

function peHeaders(image: Uint8Array): PeHeaders {
	const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
	const signatureAt = view.getUint32(0x3c, true);
	const optionalAt = signatureAt + 24;
	const sectionCount = view.getUint16(signatureAt + 6, true);
	const sectionTableAt = optionalAt + view.getUint16(signatureAt + 20, true);
	return {
		view,
		sectionCount,
		sectionCountAt: signatureAt + 6,
		imageSizeAt: optionalAt + 56,
		lastSectionAt: sectionTableAt + (sectionCount - 1) * SECTION_HEADER_SIZE,
		sectionAlignment: view.getUint32(optionalAt + 32, true),
		fileAlignment: view.getUint32(optionalAt + 36, true),
	};
}

function alignUp(value: number, alignment: number): number {
	return Math.ceil(value / alignment) * alignment;
}

/** Splits Bun's trailing payload section off, leaving the runtime image it was appended to. */
function detachPayload(exe: Uint8Array): { image: Uint8Array; payload: PayloadSection } {
	const pe = peHeaders(exe);
	const headerEnd = pe.lastSectionAt + SECTION_HEADER_SIZE;
	const name = new TextDecoder().decode(exe.subarray(pe.lastSectionAt, pe.lastSectionAt + 8)).replace(/\0+$/, "");
	const virtualAddress = pe.view.getUint32(pe.lastSectionAt + 12, true);
	const rawSize = pe.view.getUint32(pe.lastSectionAt + 16, true);
	const rawAt = pe.view.getUint32(pe.lastSectionAt + 20, true);
	if (name !== PAYLOAD_SECTION || rawAt + rawSize !== exe.byteLength) {
		throw new Error(`Expected Bun's ${PAYLOAD_SECTION} payload as the final section, found ${name}`);
	}

	const image = exe.slice(0, rawAt);
	image.fill(0, pe.lastSectionAt, headerEnd);
	const view = new DataView(image.buffer);
	view.setUint16(pe.sectionCountAt, pe.sectionCount - 1, true);
	// The payload starts on the section boundary right after the image it extended.
	view.setUint32(pe.imageSizeAt, virtualAddress, true);
	return { image, payload: { header: exe.slice(pe.lastSectionAt, headerEnd), data: exe.subarray(rawAt) } };
}

/** Appends the payload section after the final section of an edited runtime image. */
function attachPayload(image: Uint8Array, payload: PayloadSection): Uint8Array {
	const pe = peHeaders(image);
	const headerAt = pe.lastSectionAt + SECTION_HEADER_SIZE;
	const previousVirtualAddress = pe.view.getUint32(pe.lastSectionAt + 12, true);
	const previousVirtualSize = pe.view.getUint32(pe.lastSectionAt + 8, true);
	const virtualAddress = alignUp(previousVirtualAddress + previousVirtualSize, pe.sectionAlignment);
	const rawAt = alignUp(image.byteLength, pe.fileAlignment);

	const exe = new Uint8Array(rawAt + payload.data.byteLength);
	exe.set(image);
	exe.set(payload.header, headerAt);
	exe.set(payload.data, rawAt);
	const view = new DataView(exe.buffer);
	view.setUint32(headerAt + 12, virtualAddress, true);
	view.setUint32(headerAt + 20, rawAt, true);
	view.setUint16(pe.sectionCountAt, pe.sectionCount + 1, true);
	const virtualSize = view.getUint32(headerAt + 8, true);
	view.setUint32(pe.imageSizeAt, alignUp(virtualAddress + virtualSize, pe.sectionAlignment), true);
	return exe;
}
