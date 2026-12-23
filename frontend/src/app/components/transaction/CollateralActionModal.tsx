"use client";

import { useEffect, useId, useState } from "react";
import { Modal } from "../ui/Modal";

interface Props {
  open: boolean;
  onClose: () => void;
  onSubmit: (amount: string) => Promise<void>;
  title: string;
  balance?: number;
  loading?: boolean;
}

export default function CollateralActionModal({
  open,
  onClose,
  onSubmit,
  title,
  balance,
  loading,
}: Props) {
  const [amount, setAmount] = useState("");
  const [error, setError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const inputId = useId();

  useEffect(() => {
    setAmount("");
    setError("");
  }, [open]);

  const numAmount = Number(amount);
  const isValidAmount = amount !== "" && numAmount > 0 && isFinite(numAmount);
  const exceedsBalance = balance !== undefined && numAmount > balance;
  const isDisabled = isSubmitting || loading || exceedsBalance || !isValidAmount;

  const closeModal = () => {
    if (isSubmitting || loading) {
      return;
    }
    onClose();
  };

  const handleSubmit = async () => {
    setError("");
    setIsSubmitting(true);
    try {
      await onSubmit(amount);
      setAmount("");
    } catch (err) {
      const message = err instanceof Error ? err.message : "Transaction failed";
      setError(message);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Modal isOpen={open} onClose={closeModal} title={title} size="md">
      <div className="mt-4">
        <label
          htmlFor={inputId}
          className="mb-1 block text-sm font-medium text-gray-700 dark:text-zinc-300"
        >
          Amount
        </label>
        <input
          id={inputId}
          type="number"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder="0.00"
          className="w-full rounded-lg border border-gray-200 bg-white p-3 text-gray-900 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-100"
          disabled={isSubmitting}
        />

        {balance !== undefined && (
          <p className="mt-2 text-sm text-gray-500 dark:text-zinc-400">Wallet balance: {balance}</p>
        )}

        {exceedsBalance && (
          <p className="mt-2 text-sm text-red-500 dark:text-red-400">
            Amount exceeds wallet balance
          </p>
        )}

        {error && (
          <p className="mt-2 text-sm text-red-500 dark:text-red-400" role="alert">
            {error}
          </p>
        )}
      </div>

      <div className="mt-6 flex justify-end gap-3">
        <button
          onClick={closeModal}
          className="rounded-lg border px-4 py-2 text-gray-900 dark:border-zinc-700 dark:text-zinc-100"
          disabled={isSubmitting || loading}
        >
          Cancel
        </button>

        <button
          disabled={isDisabled}
          onClick={handleSubmit}
          className="rounded-lg bg-black px-4 py-2 text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950"
        >
          {isSubmitting ? "Processing..." : "Confirm"}
        </button>
      </div>
    </Modal>
  );
}
