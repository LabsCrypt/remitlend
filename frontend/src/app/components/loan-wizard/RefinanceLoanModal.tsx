"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useWallet } from "../providers/WalletProvider";
import { Modal } from "../ui/Modal";
import { Input } from "../ui/Input";
import { Button } from "../ui/Button";
import { RepaymentScheduleTable } from "./RepaymentScheduleTable";
import {
  buildRefinanceLoanTransaction,
  submitRefinanceLoanTransaction,
  useLoanAmortizationPreview,
} from "../../hooks/useApi";
import { useContractToast } from "../../hooks/useContractToast";
import {
  selectIsWalletConnected,
  selectWalletAddress,
  useWalletStore,
} from "../../stores/useWalletStore";

interface RefinanceLoanModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  loanId: string;
  currentPrincipal: number;
  currentInterestRate: number;
  defaultTermDays?: 30 | 60 | 90;
  title: string;
  submitLabel: string;
  cancelLabel: string;
  principalLabel: string;
  interestRateLabel: string;
  termLabel: string;
  previewTitle: string;
  previewDescription: string;
  busyLabel: string;
}

const TERM_OPTIONS: Array<30 | 60 | 90> = [30, 60, 90];
const LEDGERS_PER_DAY = 17280;

export function RefinanceLoanModal({
  isOpen,
  onClose,
  onSuccess,
  loanId,
  currentPrincipal,
  currentInterestRate,
  defaultTermDays = 30,
  title,
  submitLabel,
  cancelLabel,
  principalLabel,
  interestRateLabel,
  termLabel,
  previewTitle,
  previewDescription,
  busyLabel,
}: RefinanceLoanModalProps) {
  const isWalletConnected = useWalletStore(selectIsWalletConnected);
  const walletAddress = useWalletStore(selectWalletAddress);
  const { signTransaction } = useWallet();
  const toast = useContractToast();

  const [newPrincipal, setNewPrincipal] = useState<number>(
    Math.max(1, Math.round(currentPrincipal)),
  );
  const [debouncedPrincipal, setDebouncedPrincipal] = useState<number>(
    Math.max(1, Math.round(currentPrincipal)),
  );
  const [termDays, setTermDays] = useState<30 | 60 | 90>(defaultTermDays);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Re-sync form state with the latest loan props whenever the modal opens so
  // a reopened modal never shows stale principal/term values.
  const wasOpenRef = useRef(isOpen);
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      const initialPrincipal = Math.max(1, Math.round(currentPrincipal));
      setNewPrincipal(initialPrincipal);
      setDebouncedPrincipal(initialPrincipal);
      setTermDays(defaultTermDays);
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, currentPrincipal, defaultTermDays]);

  useEffect(() => {
    if (!isOpen) return;
    const timer = setTimeout(() => {
      setDebouncedPrincipal(Math.max(1, Math.round(newPrincipal)));
    }, 300);
    return () => clearTimeout(timer);
  }, [newPrincipal, isOpen]);

  const previewQuery = useLoanAmortizationPreview(
    {
      amount: Math.max(1, Math.round(debouncedPrincipal)),
      termDays,
    },
    { enabled: isOpen },
  );

  const disabled = isSubmitting || !isWalletConnected || !walletAddress;
  const newTermLedgers = useMemo(() => termDays * LEDGERS_PER_DAY, [termDays]);

  async function handleSubmit() {
    let toastId: string | number | null = null;

    if (!walletAddress) {
      toast.error("Wallet not connected", "Connect your wallet before refinancing.");
      return;
    }

    if (!Number.isFinite(newPrincipal) || newPrincipal <= 0) {
      toast.error("Invalid amount", "Enter a valid principal amount.");
      return;
    }

    try {
      setIsSubmitting(true);
      toastId = toast.showPending("Preparing refinance transaction...");
      const built = await buildRefinanceLoanTransaction({
        loanId,
        borrowerPublicKey: walletAddress,
        newAmount: Math.round(newPrincipal),
        newTerm: newTermLedgers,
      });

      const signedTxXdr = await signTransaction(built.unsignedTxXdr, {
        networkPassphrase: built.networkPassphrase,
      });

      const submitted = await submitRefinanceLoanTransaction(loanId, signedTxXdr);
      if (submitted.status !== "SUCCESS") {
        throw new Error("Transaction failed");
      }

      toast.showSuccess(toastId, {
        successMessage: "Refinance transaction confirmed",
        txHash: submitted.txHash,
      });
      onSuccess();
      onClose();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Refinance failed";
      if (toastId) {
        toast.showError(toastId, {
          errorMessage: message,
        });
      } else {
        toast.error("Refinance failed", message);
      }
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={title} className="max-w-3xl">
      <div className="space-y-5">
        <div className="grid gap-4 md:grid-cols-2">
          <Input
            label={principalLabel}
            type="number"
            min={1}
            step={1}
            value={Number.isFinite(newPrincipal) ? newPrincipal : ""}
            onChange={(event) => setNewPrincipal(Number(event.target.value))}
            disabled={disabled}
          />
          <Input
            label={interestRateLabel}
            type="number"
            min={0}
            step={0.01}
            value={Number.isFinite(currentInterestRate) ? currentInterestRate : 0}
            readOnly
            aria-readonly
            helperText="Determined on-chain from your credit score — not editable when refinancing."
          />
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium text-gray-700 dark:text-zinc-300">{termLabel}</p>
          <div className="grid grid-cols-3 gap-2">
            {TERM_OPTIONS.map((option) => (
              <button
                key={option}
                type="button"
                onClick={() => setTermDays(option)}
                disabled={disabled}
                className={`h-10 rounded-lg border text-sm font-medium transition ${
                  termDays === option
                    ? "border-blue-600 bg-blue-600 text-white"
                    : "border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
                }`}
              >
                {option}d
              </button>
            ))}
          </div>
        </div>

        {isSubmitting ? (
          <div className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
            <div className="h-4 w-40 animate-pulse rounded bg-zinc-200 dark:bg-zinc-800" />
            <div className="h-20 animate-pulse rounded bg-zinc-100 dark:bg-zinc-900" />
          </div>
        ) : previewQuery.data ? (
          <RepaymentScheduleTable
            amortization={previewQuery.data}
            title={previewTitle}
            description={previewDescription}
            compact
          />
        ) : null}

        {previewQuery.isError && (
          <p className="text-sm text-amber-600 dark:text-amber-400">
            Unable to load refinance preview right now.
          </p>
        )}

        <div className="flex justify-end gap-3">
          <Button variant="outline" onClick={onClose} disabled={isSubmitting}>
            {cancelLabel}
          </Button>
          <Button onClick={handleSubmit} isLoading={isSubmitting} disabled={disabled}>
            {isSubmitting ? busyLabel : submitLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
