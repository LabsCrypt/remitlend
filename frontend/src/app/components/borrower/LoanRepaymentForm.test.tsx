import { act, render, screen, fireEvent } from "@testing-library/react";
import { LoanRepaymentForm } from "./LoanRepaymentForm";
import { useGamificationStore } from "../../stores/useGamificationStore";

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));

// Wrap the real store so the selector-hook usage can be asserted while
// getState()/setState() keep operating on the real zustand store (#2417).
jest.mock("../../stores/useGamificationStore", () => {
  const actual = jest.requireActual("../../stores/useGamificationStore");
  const hook = jest.fn((...args: unknown[]) => actual.useGamificationStore(...args));
  Object.assign(hook, actual.useGamificationStore);
  return { ...actual, useGamificationStore: hook };
});

let mockOnSuccessCallback: (() => void) | undefined;
const mockExecuteRepayment = jest.fn();

jest.mock("../../hooks/useRepaymentOperation", () => ({
  useRepaymentOperation: ({ onSuccess }: { onSuccess?: () => void }) => {
    mockOnSuccessCallback = onSuccess;
    return {
      executeRepayment: mockExecuteRepayment,
      isLoading: false,
      error: null,
      transaction: undefined,
      clearError: jest.fn(),
    };
  },
}));

let mockConfirmCallback: (() => Promise<void>) | undefined;
const mockShow = jest.fn((_data: unknown, onConfirm: () => Promise<void>) => {
  mockConfirmCallback = onConfirm;
});

jest.mock("../../hooks/useTransactionPreview", () => ({
  useTransactionPreview: () => ({
    isOpen: false,
    data: null,
    isLoading: false,
    show: mockShow,
    close: jest.fn(),
    confirm: jest.fn(),
  }),
}));

let mockWalletAddress: string | null = "GBORROWER123";

jest.mock("../../stores/useWalletStore", () => ({
  useWalletStore: (selector: (state: { address: string | null }) => unknown) =>
    selector({ address: mockWalletAddress }),
  selectWalletAddress: (state: { address: string | null }) => state.address,
}));

const getStreak = () =>
  useGamificationStore.getState().achievements.find((a) => a.id === "streak_master");
const getAchievement = (id: string) =>
  useGamificationStore.getState().achievements.find((a) => a.id === id);

const completeRepayment = () => {
  act(() => {
    mockOnSuccessCallback?.();
  });
  act(() => {
    jest.advanceTimersByTime(1000);
  });
};

describe("LoanRepaymentForm", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockWalletAddress = "GBORROWER123";
    mockOnSuccessCallback = undefined;
    mockConfirmCallback = undefined;
    useGamificationStore.getState().resetGamification();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe("gamification rewards", () => {
    it("does not subscribe to the whole gamification store", () => {
      const futureDate = new Date(Date.now() + 86400000).toISOString();
      render(
        <LoanRepaymentForm loanId={1} totalOwed={500} dueDate={futureDate} isPastDue={false} />,
      );

      act(() => {
        useGamificationStore.getState().addXP(10, "Unrelated XP");
        useGamificationStore.getState().toggleSound();
      });

      expect(useGamificationStore).not.toHaveBeenCalled();
    });

    it("grants repayment XP and streak XP for an on-time repayment", () => {
      const futureDate = new Date(Date.now() + 86400000).toISOString();
      render(
        <LoanRepaymentForm loanId={1} totalOwed={500} dueDate={futureDate} isPastDue={false} />,
      );

      act(() => {
        mockOnSuccessCallback?.();
      });
      expect(useGamificationStore.getState().xp).toBe(50);
      expect(getAchievement("first_repayment")?.unlockedAt).toBeDefined();

      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(useGamificationStore.getState().xp).toBe(150);
    });

    it("advances streak_master progress instead of unlocking it on the first on-time payment", () => {
      const futureDate = new Date(Date.now() + 86400000).toISOString();
      render(
        <LoanRepaymentForm loanId={1} totalOwed={500} dueDate={futureDate} isPastDue={false} />,
      );

      completeRepayment();

      expect(getStreak()?.progress).toBe(1);
      expect(getStreak()?.unlockedAt).toBeUndefined();
    });

    it("unlocks streak_master only after the 10th on-time repayment", () => {
      const futureDate = new Date(Date.now() + 86400000).toISOString();
      render(
        <LoanRepaymentForm loanId={1} totalOwed={500} dueDate={futureDate} isPastDue={false} />,
      );

      for (let i = 0; i < 9; i++) completeRepayment();
      expect(getStreak()?.progress).toBe(9);
      expect(getStreak()?.unlockedAt).toBeUndefined();

      completeRepayment();
      expect(getStreak()?.progress).toBe(10);
      expect(getStreak()?.unlockedAt).toBeDefined();
    });

    it("does not grant streak XP or streak progress when repayment is late / past-due", () => {
      const pastDate = new Date(Date.now() - 86400000).toISOString();
      render(<LoanRepaymentForm loanId={1} totalOwed={500} dueDate={pastDate} isPastDue={true} />);

      completeRepayment();

      expect(useGamificationStore.getState().xp).toBe(50);
      expect(getAchievement("first_repayment")?.unlockedAt).toBeDefined();
      expect(getStreak()?.progress).toBe(0);
      expect(getStreak()?.unlockedAt).toBeUndefined();
    });
  });

  describe("wallet guard", () => {
    const enterAmountAndReview = (value: string) => {
      fireEvent.change(screen.getByLabelText(/repayment amount/i), { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: /review repayment/i }));
    };

    it("blocks the repayment with a clear error when no wallet is connected", () => {
      mockWalletAddress = null;
      render(<LoanRepaymentForm loanId={1} totalOwed={500} />);

      enterAmountAndReview("100");

      expect(screen.getByText("Connect your wallet before making a repayment.")).toBeTruthy();
      expect(mockShow).not.toHaveBeenCalled();
      expect(mockExecuteRepayment).not.toHaveBeenCalled();
    });

    it("submits the connected wallet address as the borrower", async () => {
      render(<LoanRepaymentForm loanId={1} totalOwed={500} />);

      enterAmountAndReview("100");

      expect(mockShow).toHaveBeenCalledTimes(1);
      await act(async () => {
        await mockConfirmCallback?.();
      });
      expect(mockExecuteRepayment).toHaveBeenCalledWith({
        loanId: 1,
        amount: 100,
        borrowerAddress: "GBORROWER123",
      });
    });
  });
});
