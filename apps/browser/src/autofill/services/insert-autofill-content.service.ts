import { EVENTS, TYPE_CHECK } from "@bitwarden/common/autofill/constants";

import AutofillScript, {
  AutofillInsertActions,
  FillScript,
  FillScriptActionTypes,
} from "../models/autofill-script";
import { FormFieldElement } from "../types";
import {
  currentlyInSandboxedIframe,
  elementIsFillableFormField,
  elementIsFlutterTextEditingField,
  elementIsInputElement,
  isReadonlyOrDisabledFormFieldElement,
} from "../utils";

import { AutofillOverlayContentService } from "./abstractions/autofill-overlay-content.service";
import { DomElementVisibilityService } from "./abstractions/dom-element-visibility.service";
import {
  FlutterTextEditingField,
  InsertAutofillContentService as InsertAutofillContentServiceInterface,
} from "./abstractions/insert-autofill-content.service";
import { CollectAutofillContentService } from "./collect-autofill-content.service";

class InsertAutofillContentService implements InsertAutofillContentServiceInterface {
  private readonly autofillInsertActions: AutofillInsertActions = {
    fill_by_opid: ({ opid, value }) => this.handleFillFieldByOpidAction(opid, value),
    click_on_opid: ({ opid }) => this.handleClickOnFieldByOpidAction(opid),
    focus_by_opid: ({ opid }) => this.handleFocusOnFieldByOpidAction(opid),
  };
  private showAnimations: boolean = true;
  private readonly flutterViewSelector = "flutter-view, flt-glass-pane";
  private readonly flutterFocusTimeoutMs = 500;
  private readonly flutterFocusPollIntervalMs = 10;

  /**
   * InsertAutofillContentService constructor. Instantiates the
   * DomElementVisibilityService and CollectAutofillContentService classes.
   */
  constructor(
    private domElementVisibilityService: DomElementVisibilityService,
    private collectAutofillContentService: CollectAutofillContentService,
    private autofillOverlayContentService?: AutofillOverlayContentService,
  ) {}

  /**
   * Handles autofill of the forms on the current page based on the
   * data within the passed fill script object.
   * @param {AutofillScript} fillScript
   * @param {boolean} showAnimations
   * @returns {Promise<void>}
   * @public
   */
  async fillForm(fillScript: AutofillScript, showAnimations: boolean = true) {
    this.showAnimations = showAnimations;
    if (
      !fillScript.script?.length ||
      currentlyInSandboxedIframe() ||
      this.userCancelledInsecureUrlAutofill(fillScript.requiresInsecurePageConfirmation) ||
      this.userCancelledUntrustedIframeAutofill(fillScript)
    ) {
      return;
    }

    const flutterTextEditingFields = this.getFlutterTextEditingFields(fillScript);
    for (let index = 0; index < fillScript.script.length; index++) {
      const fillScriptAction = fillScript.script[index];
      if (!flutterTextEditingFields.has(fillScriptAction[1])) {
        await this.runFillScriptAction(fillScriptAction);
      }
    }

    if (flutterTextEditingFields.size) {
      await this.fillFlutterTextEditingFields(fillScript, flutterTextEditingFields);
    }
  }

  /**
   * Gets the Flutter web text editing fields targeted by the fill script, keyed by opid.
   * @param {AutofillScript} fillScript
   * @returns {Map<string, FlutterTextEditingField>}
   * @private
   */
  private getFlutterTextEditingFields(
    fillScript: AutofillScript,
  ): Map<string, FlutterTextEditingField> {
    const flutterTextEditingFields = new Map<string, FlutterTextEditingField>();
    for (let index = 0; index < fillScript.script.length; index++) {
      const opid = fillScript.script[index][1];
      if (!opid || flutterTextEditingFields.has(opid)) {
        continue;
      }

      const element = this.collectAutofillContentService.getAutofillFieldElementByOpid(opid);
      if (elementIsFlutterTextEditingField(element)) {
        flutterTextEditingFields.set(opid, {
          element,
          host: element.closest("flt-text-editing-host"),
          id: element.id,
          name: element.name,
        });
      }
    }

    return flutterTextEditingFields;
  }

  /**
   * Fills Flutter web text editing fields. Flutter only accepts input while one of its
   * text fields has focus, and discards its inputs when the field loses focus. Focus
   * is restored to the most recently focused field before the values are inserted.
   * The fields are filled without the simulated click and focus interactions used for
   * other fields, as moving focus between Flutter's inputs closes its text editing
   * connection. Afterwards, focus is moved to the field the fill script focuses last.
   * @param {AutofillScript} fillScript
   * @param {Map<string, FlutterTextEditingField>} flutterTextEditingFields
   * @private
   */
  private async fillFlutterTextEditingFields(
    fillScript: AutofillScript,
    flutterTextEditingFields: Map<string, FlutterTextEditingField>,
  ) {
    await this.restoreFlutterTextEditingFocus();

    for (let index = 0; index < fillScript.script.length; index++) {
      const [action, opid, value] = fillScript.script[index];
      const flutterTextEditingField = flutterTextEditingFields.get(opid);
      if (action !== FillScriptActionTypes.fill_by_opid || !flutterTextEditingField || !value) {
        continue;
      }

      this.insertValueIntoFlutterTextEditingField(
        this.findCurrentFlutterTextEditingField(flutterTextEditingField),
        value,
      );
    }

    const focusTarget = this.getLastFocusedFlutterTextEditingField(
      fillScript,
      flutterTextEditingFields,
    );
    if (focusTarget) {
      await this.moveFlutterTextEditingFocusToField(focusTarget);
    }
  }

  /**
   * Gets the Flutter web text editing field targeted by the last focus action of the
   * fill script.
   * @param {AutofillScript} fillScript
   * @param {Map<string, FlutterTextEditingField>} flutterTextEditingFields
   * @returns {FlutterTextEditingField | undefined}
   * @private
   */
  private getLastFocusedFlutterTextEditingField(
    fillScript: AutofillScript,
    flutterTextEditingFields: Map<string, FlutterTextEditingField>,
  ): FlutterTextEditingField | undefined {
    for (let index = fillScript.script.length - 1; index >= 0; index--) {
      const [action, opid] = fillScript.script[index];
      if (action === FillScriptActionTypes.focus_by_opid) {
        return flutterTextEditingFields.get(opid);
      }
    }

    return undefined;
  }

  /**
   * Moves focus from the focused Flutter web text field to the passed field. Flutter
   * only moves focus between its fields through its own focus traversal, so a Tab key
   * press is simulated. If the next field in the traversal order is not the passed
   * field, a Shift+Tab key press returns focus to the previously focused field.
   * @param {FlutterTextEditingField} flutterTextEditingField
   * @private
   */
  private async moveFlutterTextEditingFocusToField(
    flutterTextEditingField: FlutterTextEditingField,
  ) {
    const initialActiveElement = document.activeElement;
    if (
      !elementIsFlutterTextEditingField(initialActiveElement) ||
      this.isMatchingFlutterTextEditingField(initialActiveElement, flutterTextEditingField)
    ) {
      return;
    }

    this.simulateTabKeyPress(initialActiveElement);
    await this.waitForCondition(() => document.activeElement !== initialActiveElement);

    const nextActiveElement = document.activeElement;
    if (
      !nextActiveElement ||
      nextActiveElement === initialActiveElement ||
      this.isMatchingFlutterTextEditingField(nextActiveElement, flutterTextEditingField)
    ) {
      return;
    }

    this.simulateTabKeyPress(nextActiveElement, true);
    await this.waitForCondition(() => document.activeElement !== nextActiveElement);
  }

  /**
   * Identifies whether an element is the current input of a Flutter web text editing field.
   * @param {Element} element
   * @param {FlutterTextEditingField} flutterTextEditingField
   * @returns {boolean}
   * @private
   */
  private isMatchingFlutterTextEditingField(
    element: Element,
    { id, name }: FlutterTextEditingField,
  ): boolean {
    if (!elementIsFlutterTextEditingField(element)) {
      return false;
    }

    if (id) {
      return element.id === id;
    }

    return !!name && element.name === name;
  }

  /**
   * Restores focus to the most recently focused Flutter web text field by simulating a
   * click at the position where the field was last seen. Flutter draws its fields on a
   * canvas, so focusing the hidden input element does not reopen the field.
   * @private
   */
  private async restoreFlutterTextEditingFocus() {
    if (elementIsFlutterTextEditingField(document.activeElement)) {
      return;
    }

    const focusedFieldRects = this.autofillOverlayContentService?.getFocusedFieldRects();
    const { top, left, width, height } = focusedFieldRects ?? {};
    if (top == null || left == null || width == null || height == null) {
      return;
    }

    const clientX = left + width / 2;
    const clientY = top + height / 2;
    const flutterViewElement = document
      .elementsFromPoint(clientX, clientY)
      .find((element) => element.closest(this.flutterViewSelector));
    if (!flutterViewElement) {
      return;
    }

    this.simulatePointerClickAtPosition(flutterViewElement, clientX, clientY);
    await this.waitForCondition(() => elementIsFlutterTextEditingField(document.activeElement));
  }

  /**
   * Waits for a condition to be met, up to the Flutter focus timeout. Flutter handles
   * pointer and keyboard events asynchronously.
   * @param {() => boolean} condition
   * @private
   */
  private async waitForCondition(condition: () => boolean) {
    for (
      let elapsedMs = 0;
      elapsedMs < this.flutterFocusTimeoutMs && !condition();
      elapsedMs += this.flutterFocusPollIntervalMs
    ) {
      await new Promise((resolve) => setTimeout(resolve, this.flutterFocusPollIntervalMs));
    }
  }

  /**
   * Finds the input that currently represents a Flutter web text editing field. Flutter
   * replaces its inputs when a field receives focus, so a disconnected element is looked
   * up again by its id or name.
   * @param {FlutterTextEditingField} flutterTextEditingField
   * @returns {HTMLInputElement | HTMLTextAreaElement | null}
   * @private
   */
  private findCurrentFlutterTextEditingField({
    element,
    host,
    id,
    name,
  }: FlutterTextEditingField): HTMLInputElement | HTMLTextAreaElement | null {
    if (element.isConnected) {
      return element;
    }

    let selector: string;
    if (id) {
      selector = `#${CSS.escape(id)}`;
    } else if (name) {
      selector = `[name="${CSS.escape(name)}"]`;
    } else {
      return null;
    }

    const currentElement = host?.isConnected
      ? host.querySelector(selector)
      : document.querySelector(`flt-text-editing-host ${selector}`);

    return elementIsFlutterTextEditingField(currentElement) ? currentElement : null;
  }

  /**
   * Inserts a value into a Flutter web text editing field and triggers the input
   * events that Flutter listens for.
   * @param {HTMLInputElement | HTMLTextAreaElement | null} element
   * @param {string} value
   * @private
   */
  private insertValueIntoFlutterTextEditingField(
    element: HTMLInputElement | HTMLTextAreaElement | null,
    value: string,
  ) {
    if (!element || element.value === value || isReadonlyOrDisabledFormFieldElement(element)) {
      return;
    }

    element.value = value;
    this.simulateInputElementChangedEvent(element);
  }

  /**
   * Checks if the autofill is occurring on a page that can be considered secure. If the page is not secure,
   * the user is prompted to confirm that they want to autofill on the page.
   * The background determines whether the cipher holds an HTTPS URI that applies to this page.
   * @param {boolean} requiresInsecurePageConfirmation
   * @returns {boolean}
   * @private
   */
  private userCancelledInsecureUrlAutofill(requiresInsecurePageConfirmation?: boolean): boolean {
    if (
      !requiresInsecurePageConfirmation ||
      globalThis.location.protocol !== "http:" ||
      !this.isPasswordFieldWithinDocument()
    ) {
      return false;
    }

    const confirmationWarning = [
      chrome.i18n.getMessage("insecurePageWarning"),
      chrome.i18n.getMessage("insecurePageWarningFillPrompt", [globalThis.location.hostname]),
    ].join("\n\n");

    return !globalThis.confirm(confirmationWarning);
  }

  /**
   * Checks if there is a password field within the current document. Includes
   * password fields that are present within the shadow DOM.
   * @returns {boolean}
   * @private
   */
  private isPasswordFieldWithinDocument(): boolean {
    return this.collectAutofillContentService.isPasswordFieldWithinDocument();
  }

  /**
   * Checking if the autofill is occurring within an untrusted iframe. If the page is within an untrusted iframe,
   * the user is prompted to confirm that they want to autofill on the page. If the user cancels the autofill,
   * the script will not continue.
   *
   * Note: confirm() is blocked by sandboxed iframes, but we don't want to fill sandboxed iframes anyway.
   * If this occurs, confirm() returns false without displaying the dialog box, and autofill will be aborted.
   * The browser may print a message to the console, but this is not a standard error that we can handle.
   * @param {AutofillScript} fillScript
   * @returns {boolean}
   * @private
   */
  private userCancelledUntrustedIframeAutofill(fillScript: AutofillScript): boolean {
    if (!fillScript.untrustedIframe) {
      return false;
    }

    const confirmationWarning = [
      chrome.i18n.getMessage("autofillIframeWarning"),
      chrome.i18n.getMessage("autofillIframeWarningTip", [globalThis.location.hostname]),
    ].join("\n\n");

    return !globalThis.confirm(confirmationWarning);
  }

  /**
   * Runs the autofill action based on the action type and the opid.
   * Each action is subsequently delayed by 20 milliseconds.
   * @param {FillScript} [action, opid, value]
   * @returns {Promise<void>}
   * @private
   */
  private runFillScriptAction = ([action, opid, value]: FillScript): Promise<void> => {
    if (!opid || !this.autofillInsertActions[action]) {
      return Promise.resolve();
    }

    const delayActionsInMilliseconds = 20;
    return new Promise((resolve) =>
      setTimeout(() => {
        if (action === FillScriptActionTypes.fill_by_opid && !!value?.length) {
          this.autofillInsertActions.fill_by_opid({ opid, value });
        } else if (action === FillScriptActionTypes.click_on_opid) {
          this.autofillInsertActions.click_on_opid({ opid });
        } else if (action === FillScriptActionTypes.focus_by_opid) {
          this.autofillInsertActions.focus_by_opid({ opid });
        }

        resolve();
      }, delayActionsInMilliseconds),
    );
  };

  /**
   * Queries the DOM for an element by opid and inserts the passed value into the element.
   * @param {string} opid
   * @param {string} value
   * @private
   */
  private handleFillFieldByOpidAction(opid: string, value: string) {
    const element = this.collectAutofillContentService.getAutofillFieldElementByOpid(opid);
    this.insertValueIntoField(element, value);
  }

  /**
   * Handles finding an element by opid and triggering a click event on the element.
   * @param {string} opid
   * @private
   */
  private handleClickOnFieldByOpidAction(opid: string) {
    const element = this.collectAutofillContentService.getAutofillFieldElementByOpid(opid);

    if (element) {
      this.triggerClickOnElement(element);
    }
  }

  /**
   * Handles finding an element by opid and triggering click and focus events on the element.
   * To ensure that we trigger a blur event correctly on a filled field, we first check if the
   * element is already focused. If it is, we blur the element before focusing on it again.
   *
   * @param {string} opid - The opid of the element to focus on.
   */
  private handleFocusOnFieldByOpidAction(opid: string) {
    const element = this.collectAutofillContentService.getAutofillFieldElementByOpid(opid);

    if (!element) {
      return;
    }

    if (document.activeElement === element) {
      element.blur();
    }

    this.simulateUserMouseClickAndFocusEventInteractions(element, true);
  }

  /**
   * Identifies the type of element passed and inserts the value into the element.
   * Will trigger simulated events on the element to ensure that the element is
   * properly updated.
   * @param {FormFieldElement | null} element
   * @param {string} value
   * @private
   */
  private insertValueIntoField(element: FormFieldElement | null, value: string) {
    if (!element || !value) {
      return;
    }

    const elementValue = (element as HTMLInputElement)?.value || element?.innerText || "";
    const elementAlreadyHasTheValue = !!(elementValue?.length && elementValue === value);

    if (elementAlreadyHasTheValue || isReadonlyOrDisabledFormFieldElement(element)) {
      return;
    }

    if (!elementIsFillableFormField(element)) {
      this.handleInsertValueAndTriggerSimulatedEvents(element, () => (element.innerText = value));
      return;
    }

    const isFillableCheckboxOrRadioElement =
      elementIsInputElement(element) &&
      new Set(["checkbox", "radio"]).has(element.type) &&
      new Set(["true", "y", "1", "yes", "✓"]).has(String(value).toLowerCase());
    if (isFillableCheckboxOrRadioElement) {
      this.handleInsertValueAndTriggerSimulatedEvents(element, () => (element.checked = true));
      return;
    }

    this.handleInsertValueAndTriggerSimulatedEvents(element, () => (element.value = value));
  }

  /**
   * Simulates pre- and post-insert events on the element meant to mimic user interactions
   * while inserting the autofill value into the element.
   * @param {FormFieldElement} element
   * @param {Function} valueChangeCallback
   * @private
   */
  private handleInsertValueAndTriggerSimulatedEvents(
    element: FormFieldElement,
    valueChangeCallback: CallableFunction,
  ): void {
    this.triggerPreInsertEventsOnElement(element);
    valueChangeCallback();
    this.triggerPostInsertEventsOnElement(element);
    this.triggerFillAnimationOnElement(element);
  }

  /**
   * Simulates a mouse click event on the element, including focusing the event, and
   * the triggers a simulated keyboard event on the element. Will attempt to ensure
   * that the initial element value is not arbitrarily changed by the simulated events.
   * @param {FormFieldElement} element
   * @private
   */
  private triggerPreInsertEventsOnElement(element: FormFieldElement): void {
    const initialElementValue = "value" in element ? element.value : "";

    this.simulateUserMouseClickAndFocusEventInteractions(element);
    this.simulateUserKeyboardEventInteractions(element);

    if ("value" in element && initialElementValue !== element.value) {
      element.value = initialElementValue;
    }
  }

  /**
   * Simulates a keyboard event on the element before assigning the autofilled value to the element, and then
   * simulates an input change event on the element to trigger expected events after autofill occurs.
   * @param {FormFieldElement} element
   * @private
   */
  private triggerPostInsertEventsOnElement(element: FormFieldElement): void {
    const autofilledValue = "value" in element ? element.value : "";
    this.simulateUserKeyboardEventInteractions(element);

    if ("value" in element && autofilledValue !== element.value) {
      element.value = autofilledValue;
    }

    this.simulateInputElementChangedEvent(element);
  }

  /**
   * Identifies if a passed element can be animated and sets a class on the element
   * to trigger a CSS animation. The animation is removed after a short delay.
   * @param {FormFieldElement} element
   * @private
   */
  private triggerFillAnimationOnElement(element: FormFieldElement): void {
    if (!this.showAnimations) {
      return;
    }

    const skipAnimatingElement =
      elementIsFillableFormField(element) &&
      !new Set(["email", "text", "password", "number", "tel", "url"]).has(element?.type);

    if (this.domElementVisibilityService.isElementHiddenByCss(element) || skipAnimatingElement) {
      return;
    }

    element.classList.add("com-bitwarden-browser-animated-fill");
    setTimeout(() => element.classList.remove("com-bitwarden-browser-animated-fill"), 200);
  }

  /**
   * Simulates a click  event on the element.
   * @param {HTMLElement} element
   * @private
   */
  private triggerClickOnElement(element?: HTMLElement): void {
    if (!element || typeof element.click !== TYPE_CHECK.FUNCTION) {
      return;
    }

    element.click();
  }

  /**
   * Simulates a focus event on the element. Will optionally reset the value of the element
   * if the element has a value property.
   * @param {HTMLElement | undefined} element
   * @param {boolean} shouldResetValue
   * @private
   */
  private triggerFocusOnElement(element: HTMLElement | undefined, shouldResetValue = false): void {
    if (!element || typeof element.focus !== TYPE_CHECK.FUNCTION) {
      return;
    }

    let initialValue = "";
    if (shouldResetValue && "value" in element) {
      initialValue = String(element.value);
    }

    element.focus();

    if (initialValue && "value" in element) {
      element.value = initialValue;
    }
  }

  /**
   * Simulates a mouse click and focus event on the element.
   * @param {FormFieldElement} element
   * @param {boolean} shouldResetValue
   * @private
   */
  private simulateUserMouseClickAndFocusEventInteractions(
    element: FormFieldElement,
    shouldResetValue = false,
  ): void {
    this.triggerClickOnElement(element);
    this.triggerFocusOnElement(element, shouldResetValue);
  }

  /**
   * Simulates the pointer and mouse events of a user clicking at a position on the page.
   * @param {Element} element - The element to dispatch the events on.
   * @param {number} clientX
   * @param {number} clientY
   * @private
   */
  private simulatePointerClickAtPosition(element: Element, clientX: number, clientY: number): void {
    const eventInit: PointerEventInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX,
      clientY,
      button: 0,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
    };
    element.dispatchEvent(new PointerEvent("pointerdown", { ...eventInit, buttons: 1 }));
    element.dispatchEvent(new MouseEvent("mousedown", { ...eventInit, buttons: 1 }));
    element.dispatchEvent(new PointerEvent("pointerup", { ...eventInit, buttons: 0 }));
    element.dispatchEvent(new MouseEvent("mouseup", { ...eventInit, buttons: 0 }));
    element.dispatchEvent(new MouseEvent("click", { ...eventInit, buttons: 0 }));
  }

  /**
   * Simulates a Tab key press on the element. A Shift+Tab key press is simulated with
   * separate Shift key events, as Flutter tracks the state of modifier keys from their
   * own key events.
   * @param {Element} element
   * @param {boolean} shift
   * @private
   */
  private simulateTabKeyPress(element: Element, shift = false): void {
    const eventInit: KeyboardEventInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      shiftKey: shift,
    };
    const shiftKeyInit: KeyboardEventInit = { ...eventInit, key: "Shift", code: "ShiftLeft" };
    const tabKeyInit: KeyboardEventInit = { ...eventInit, key: "Tab", code: "Tab" };

    if (shift) {
      element.dispatchEvent(new KeyboardEvent(EVENTS.KEYDOWN, shiftKeyInit));
    }
    element.dispatchEvent(new KeyboardEvent(EVENTS.KEYDOWN, tabKeyInit));
    element.dispatchEvent(new KeyboardEvent(EVENTS.KEYUP, tabKeyInit));
    if (shift) {
      element.dispatchEvent(new KeyboardEvent(EVENTS.KEYUP, { ...shiftKeyInit, shiftKey: false }));
    }
  }

  /**
   * Simulates several keyboard events on the element, mocking a user interaction with the element.
   * @param {FormFieldElement} element
   * @private
   */
  private simulateUserKeyboardEventInteractions(element: FormFieldElement): void {
    const simulatedKeyboardEvents = [EVENTS.KEYDOWN, EVENTS.KEYUP];
    for (let index = 0; index < simulatedKeyboardEvents.length; index++) {
      element.dispatchEvent(new KeyboardEvent(simulatedKeyboardEvents[index], { bubbles: true }));
    }
  }

  /**
   * Simulates an input change event on the element, mocking behavior that would occur if a user
   * manually changed a value for the element.
   * @param {FormFieldElement} element
   * @private
   */
  private simulateInputElementChangedEvent(element: FormFieldElement): void {
    const simulatedInputEvents = [EVENTS.INPUT, EVENTS.CHANGE];
    for (let index = 0; index < simulatedInputEvents.length; index++) {
      element.dispatchEvent(new Event(simulatedInputEvents[index], { bubbles: true }));
    }
  }
}

export default InsertAutofillContentService;
