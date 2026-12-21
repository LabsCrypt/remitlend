/**
 * components/transaction/TransactionPreviewModal.test.tsx
 *
 * The modal must stay open while a transaction is in flight: Escape, a
 * backdrop click and the close button are ignored until loading ends.
 */

import { render, screen, fireEvent } from "@testing-library/react";
import { TransactionPreviewModal, type TransactionPreviewData } from "./TransactionPreviewModal";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

const data: TransactionPreviewData = {
  operations: [{ type: "repay", description: "Repay loan", amount: "10", token: "USDC" }],
  balanceChanges: [{ token: "USDC", change: "-10", isPositive: false }],
  network: "testnet",
};

function renderModal(isLoading: boolean) {
  const onClose = jest.fn();
  render(
    <TransactionPreviewModal
      isOpen
      onClose={onClose}
      onConfirm={jest.fn()}
      data={data}
      isLoading={isLoading}
    />,
  );
  return onClose;
}

const backdrop = () => document.querySelector(".backdrop-blur-sm") as HTMLElement;
const closeButton = () => screen.getByRole("button", { name: "close" });

describe("TransactionPreviewModal dismissal", () => {
  describe("while loading", () => {
    it.each([
      ["Escape", () => fireEvent.keyDown(document, { key: "Escape" })],
      ["a backdrop click", () => fireEvent.click(backdrop())],
      ["the close button", () => fireEvent.click(closeButton())],
    ])("ignores %s", (_, dismiss) => {
      const onClose = renderModal(true);

      dismiss();

      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });
  });

  describe("when idle", () => {
    it.each([
      ["Escape", () => fireEvent.keyDown(document, { key: "Escape" })],
      ["a backdrop click", () => fireEvent.click(backdrop())],
      ["the close button", () => fireEvent.click(closeButton())],
    ])("closes on %s", (_, dismiss) => {
      const onClose = renderModal(false);

      dismiss();

      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});
