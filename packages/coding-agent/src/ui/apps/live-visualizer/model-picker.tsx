/** @jsxImportSource @oh-my-pi/pi-tui */
/** The live bar's voice model picker: GPT-Live or Grok Voice, by the account that runs it (`live/models.ts`). */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { isLiveVoiceModel, type LiveVoiceModel } from "../../../live/models";
import { SelectSheet } from "../../overlays/pickers/select-sheet";

export interface LiveModelPickerProps {
	/** `liveModelPickerItems`; a disabled row is not picked. */
	readonly items: readonly TspPickerItem[];
	/** The model the call runs on. */
	readonly current: LiveVoiceModel;
	onPick(model: LiveVoiceModel): void;
	onCancel(): void;
}

export function LiveModelPicker(props: LiveModelPickerProps): JSXNode {
	return (
		<SelectSheet
			title="Voice model"
			icon="voice"
			noun="voice models"
			anchor="composer"
			items={props.items}
			current={[props.current]}
			term={{ title: "Voice model", hint: null }}
			onPick={id => {
				if (isLiveVoiceModel(id) && !props.items.find(item => item.id === id)?.disabled) props.onPick(id);
			}}
			onCancel={props.onCancel}
		/>
	);
}
