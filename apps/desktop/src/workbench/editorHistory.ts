import { history, historyField } from "@codemirror/commands";
import { Compartment, EditorState, Prec, Transaction, type TransactionSpec } from "@codemirror/state";

const historyStart = new Compartment();
const emptyHistory = EditorState.create({ extensions: historyField }).field(historyField);
export const fileHistory = [history(), historyStart.of([])];
export const historyFields = { history: historyField };

export function diskReplacement(): TransactionSpec {
  // addToHistory(false) alone maps old undo/redo operations through the
  // replacement. Reinitialize just this field in the same transaction. Each
  // initializer must be new and take precedence over a cached fromJSON one.
  return {
    effects: historyStart.reconfigure(Prec.highest(historyField.init(() => emptyHistory))),
    annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)],
  };
}
