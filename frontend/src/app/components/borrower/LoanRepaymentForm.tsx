"use client";

import { useEffect, useRef, useState } from "react";
import { Card, CardHeader, CardTitle, CardContent } from "../ui/Card";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { TransactionPreviewModal } from "../transaction/TransactionPreviewModal";
import { useTransactionPreview } from "../../hooks/useTransactionPreview";
import { formatLoanRepayment } from "../../utils/transactionFormatter";
import { DollarSign, AlertCircle } from "lucide-react";
import { useGamificationStore } from "../../stores/useGamificationStore";
import { useRepaymentOperation } from "../../hooks/useRepaymentOperation";
import { OperationProgress } from "../ui/OperationProgress";
import { useWalletStore, selectWalletAddress } from "../../stores/useWalletStore";
import {
  buildAmountHelperText,
  getPrecisionError,
  parseAmount,
  sanitizeAmountInput,
  formatAmountOnBlur,
  getAssetDecimals,
} from "../../utils/amount";
import { formatCurrency, formatCurrencyNoSymbol } from "./loanFormatters";
import { useLocale } from "next-intl";

interface LoanRepaymentFormProps {
  loanId: number;
  totalOwed: number;
  minPayment?: number;
  dueDate?: string | Date;
  isPastDue?: boolean;
}
export function LoanRepaymentForm({
  loanId,
  totalOwed,
  minPayment = 0,
  dueDate,
  isPastDue,
}: LoanRepaymentFormProps) {
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  const txPreview = useTransactionPreview();
  const address = useWalletStore(selectWalletAddress);
  const locale = useLocale();
  const streakTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (streakTimerRef.current !== null) {
        clearTimeout(streakTimerRef.current);
      }
    };
  }, []);

  const repayment = useRepaymentOperation({
    onSuccess: () => {
      // Read actions imperatively instead of subscribing to the whole store,
      // which re-rendered this form on every XP/sound/animation change.
      const { addXP, unlockAchievement } = useGamificationStore.getState();
      addXP(50, "Loan repayment");
      unlockAchievement("first_repayment");
      const isOnTime =
        isPastDue === false ||
        (dueDate ? new Date().getTime() <= new Date(dueDate).getTime() : isPastDue !== true);
      if (isOnTime) {
        if (streakTimerRef.current !== null) {
          clearTimeout(streakTimerRef.current);
        }
        streakTimerRef.current = setTimeout(() => {
          streakTimerRef.current = null;
          const gamification = useGamificationStore.getState();
          gamification.addXP(100, "On-time repayment streak");
          // streak_master requires a 10-payment streak: advance its progress by
          // one; updateAchievementProgress unlocks it once maxProgress is reached.
          const streak = gamification.achievements.find((a) => a.id === "streak_master");
          gamification.updateAchievementProgress("streak_master", (streak?.progress ?? 0) + 1);
        }, 1000);
      }
      setAmount("");
    },
  });
  const precisionError = getPrecisionError(amount, "USDC");
  const helperText = buildAmountHelperText(amount, "USDC", getAssetDecimals("USDC"));

  const handleAmountChange = (value: string) => {
    setAmount(sanitizeAmountInput(value));
    setError(null);
  };

  const handleAmountBlur = (value: string) => {
    const formatted = formatAmountOnBlur(value, "USDC");
    if (formatted && formatted !== value) {
      setAmount(formatted);
    }
  };

  const validateAmount = (): boolean => {
    const numAmount = parseAmount(amount);

    if (!amount || isNaN(numAmount)) {
      setError("Please enter a valid amount");
      return false;
    }

    if (precisionError) {
      setError(precisionError);
      return false;
    }

    if (numAmount <= 0) {
      setError("Amount must be greater than 0");
      return false;
    }

    // The protocol minimum only bounds an *instalment*. It must never be
    // applied to a payoff: once the remaining balance drops below the minimum,
    // requiring at least `minPayment` and also refusing anything above
    // `totalOwed` left the borrower with no valid amount at all and trapped the
    // loan open, accruing late penalties they could do nothing about (#1810).
    // Paying off what is left is always allowed.
    const effectiveMin = Math.min(minPayment, totalOwed);

    if (effectiveMin > 0 && numAmount < effectiveMin) {
      setError(`Minimum payment is ${formatCurrencyNoSymbol(effectiveMin, locale)} USDC`);
      return false;
    }

    if (numAmount > totalOwed) {
      setError(
        `Amount cannot exceed total owed (${formatCurrencyNoSymbol(totalOwed, locale)} USDC)`,
      );
      return false;
    }

    return true;
  };

  const handleRepayClick = () => {
    if (!address) {
      setError("Connect your wallet before making a repayment.");
      return;
    }

    if (!validateAmount()) return;

    const numAmount = parseAmount(amount);

    const previewData = formatLoanRepayment({
      loanId,
      amount: numAmount,
    });

    txPreview.show(previewData, async () => {
      await repayment.executeRepayment({
        loanId,
        amount: numAmount,
        borrowerAddress: address,
      });
    });
  };

  const handlePayFullAmount = () => {
    // Previously hardcoded `.toFixed(7)` regardless of asset — for a
    // 2-decimal asset like USDC that both mis-displays the amount (showing
    // 7 fractional digits) and rounds half-up via `toFixed`, which can
    // disagree with the backend's half-even settlement by a sub-cent unit.
    // `getAssetDecimals` matches this form's asset precision; the shared
    // money policy's rounding mode is applied consistently everywhere else
    // via `frontend/lib/money/format.ts`.
    setAmount(totalOwed.toFixed(getAssetDecimals("USDC")).replace(/\.?0+$/, ""));
    setError(null);
  };

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Repay Loan #{loanId}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-6">
          {/* Loan Summary */}
          <div className="rounded-lg bg-gray-50 p-4 dark:bg-zinc-900/50">
            <div className="flex justify-between items-center mb-2">
              <span className="text-sm text-gray-600 dark:text-zinc-400">Total Owed</span>
              <span className="text-2xl font-bold text-gray-900 dark:text-zinc-100">
                {formatCurrencyNoSymbol(totalOwed, locale)} USDC
              </span>
            </div>
            {minPayment > 0 && (
              <div className="flex justify-between items-center">
                <span className="text-xs text-gray-500 dark:text-zinc-500">
                  {totalOwed <= minPayment ? "Minimum Payment (payoff)" : "Minimum Payment"}
                </span>
                <span className="text-sm font-medium text-gray-700 dark:text-zinc-300">
                  {formatCurrencyNoSymbol(Math.min(minPayment, totalOwed), locale)} USDC
                </span>
              </div>
            )}
          </div>

          {/* Amount Input */}
          <div className="space-y-2">
            <Input
              type="text"
              inputMode="decimal"
              label="Repayment Amount"
              placeholder="0.00"
              step="0.01"
              value={amount}
              onChange={(e) => handleAmountChange(e.target.value)}
              onBlur={(e) => handleAmountBlur(e.target.value)}
              error={error || precisionError || undefined}
              leftIcon={<DollarSign className="h-4 w-4" />}
              required
              helperText={
                helperText ?? "Enter the amount you want to repay in USDC (max 2 decimals)"
              }
            />

            <Button variant="ghost" size="sm" onClick={handlePayFullAmount} className="w-full">
              Pay Full Amount ({formatCurrencyNoSymbol(totalOwed, locale)} USDC)
            </Button>
          </div>

          {/* Info Box */}
          <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 dark:border-blue-900/50 dark:bg-blue-950/20">
            <div className="flex gap-2">
              <AlertCircle className="h-4 w-4 text-blue-600 dark:text-blue-400 flex-shrink-0 mt-0.5" />
              <p className="text-xs text-blue-800 dark:text-blue-300">
                Repaying your loan on time improves your credit score and unlocks better rates for
                future loans.
              </p>
            </div>
          </div>

          <p className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-2">
            <span className="text-red-600">*</span> Required field
          </p>

          <OperationProgress transaction={repayment.transaction} type="repayment" />

          {repayment.error && (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              {repayment.error}
            </p>
          )}

          {/* Action Button */}
          <Button
            variant="primary"
            onClick={handleRepayClick}
            disabled={!amount || !!error || !!precisionError || repayment.isLoading}
            className="w-full"
          >
            {repayment.isLoading ? "Processing..." : "Review Repayment"}
          </Button>
        </CardContent>
      </Card>

      {/* Transaction Preview Modal */}
      {txPreview.data && (
        <TransactionPreviewModal
          isOpen={txPreview.isOpen}
          onClose={txPreview.close}
          onConfirm={txPreview.confirm}
          data={txPreview.data}
          isLoading={txPreview.isLoading}
        />
      )}
    </>
  );
}
