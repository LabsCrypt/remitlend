import { render, screen, fireEvent } from "@testing-library/react";
import { RecentTransactionsDrawer } from "./RecentTransactionsDrawer";
import { useMyTransactions } from "../../hooks/useApi";
import { useUserStore } from "../../stores/useUserStore";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => {
    const messages: Record<string, string> = {
      open: "Open recent transactions",
      close: "Close",
      title: "Recent transactions",
      description: "Your latest activity",
      loading: "Loading recent activity…",
      error: "Could not load recent transactions.",
      empty: "No recent activity yet.",
      signIn: "Sign in to view your recent transactions.",
    };
    return messages[key] ?? key;
  },
}));

jest.mock("../../hooks/useApi", () => ({
  useMyTransactions: jest.fn(),
}));

jest.mock("../../stores/useUserStore", () => ({
  useUserStore: jest.fn(),
}));

jest.mock("../ui/TxHashLink", () => ({
  TxHashLink: () => null,
}));

const mockAuthToken = (authToken: string | null) => {
  jest
    .mocked(useUserStore)
    .mockImplementation((selector) => selector({ authToken } as Parameters<typeof selector>[0]));
};

describe("RecentTransactionsDrawer", () => {
  beforeEach(() => {
    jest.mocked(useMyTransactions).mockReturnValue({
      data: { items: [] },
      isLoading: false,
      isError: false,
    } as unknown as ReturnType<typeof useMyTransactions>);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it("labels the dialog with its title and prompts signed-out users to sign in", () => {
    mockAuthToken(null);
    render(<RecentTransactionsDrawer />);

    fireEvent.click(screen.getByRole("button", { name: "Open recent transactions" }));

    expect(screen.getByRole("dialog", { name: "Recent transactions" })).toBeInTheDocument();
    expect(screen.getByText("Sign in to view your recent transactions.")).toBeInTheDocument();
    expect(screen.queryByText("No recent activity yet.")).not.toBeInTheDocument();
  });

  it("closes when Escape is pressed", () => {
    mockAuthToken("token");
    render(<RecentTransactionsDrawer />);

    fireEvent.click(screen.getByRole("button", { name: "Open recent transactions" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
