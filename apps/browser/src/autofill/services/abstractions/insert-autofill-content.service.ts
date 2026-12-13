import AutofillScript from "../../models/autofill-script";

/**
 * A Flutter web text editing field targeted by a fill script, along with the
 * attributes needed to find the field again after Flutter recreates its input.
 */
type FlutterTextEditingField = {
  element: HTMLInputElement | HTMLTextAreaElement;
  host: Element | null;
  id: string;
  name: string;
};

interface InsertAutofillContentService {
  fillForm(fillScript: AutofillScript, showAnimations?: boolean): void;
}

export { FlutterTextEditingField, InsertAutofillContentService };
