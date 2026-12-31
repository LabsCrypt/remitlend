/**
 * components/providers/WalletProvider.test.tsx
 *
 * Signing without an explicit passphrase (#2404) and Freighter watcher cleanup
 * when the provider goes away before the API has loaded (#2405).
 */

const mockApi = {
  isConnected: jest.fn().mockResolvedValue({ isConnected: false }),
  signTransaction: jest.fn(),
  watchAddress: jest.fn(),
  watchNetwork: jest.fn(),
};

jest.mock("@stellar/freighter-api", () => mockApi);

import { act, render } from "@testing-library/react";
import { useWalletStore } from "../../stores/useWalletStore";
import { NETWORK_PASSPHRASES } from "../../utils/networkPassphrase";
import { useWallet, WalletProvider } from "./WalletProvider";

type Wallet = ReturnType<typeof useWallet>;

const renderProvider = () => {
  const captured: { wallet?: Wallet } = {};
  const Probe = () => {
    captured.wallet = useWallet();
    return null;
  };
  const view = render(
    <WalletProvider>
      <Probe />
    </WalletProvider>,
  );
  return { captured, ...view };
};

const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

describe("WalletProvider", () => {
  const unwatchAddress = jest.fn();
  const unwatchNetwork = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    mockApi.isConnected.mockResolvedValue({ isConnected: false });
    mockApi.signTransaction.mockResolvedValue("signed-xdr");
    mockApi.watchAddress.mockReturnValue(unwatchAddress);
    mockApi.watchNetwork.mockReturnValue(unwatchNetwork);
    useWalletStore.setState({ network: null, shouldAutoReconnect: false });
  });

  it.each([
    [null, NETWORK_PASSPHRASES.TESTNET],
    ["PUBLIC", NETWORK_PASSPHRASES.PUBLIC],
    ["FUTURENET", NETWORK_PASSPHRASES.FUTURENET],
  ])("signs on network %s without an explicit passphrase", async (name, expected) => {
    useWalletStore.setState({
      network: name ? { chainId: 1, name, isSupported: true } : null,
    });
    const { captured } = renderProvider();
    await flush();

    await expect(captured.wallet!.signTransaction("unsigned-xdr")).resolves.toBe("signed-xdr");
    expect(mockApi.signTransaction).toHaveBeenCalledWith("unsigned-xdr", {
      networkPassphrase: expected,
    });
  });

  it("does not register watchers if unmounted before the API loads", async () => {
    const { unmount } = renderProvider();
    unmount();
    await flush();

    expect(mockApi.watchAddress).not.toHaveBeenCalled();
    expect(mockApi.watchNetwork).not.toHaveBeenCalled();
  });

  it("removes registered watchers on unmount", async () => {
    const { unmount } = renderProvider();
    await flush();
    unmount();

    expect(unwatchAddress).toHaveBeenCalledTimes(1);
    expect(unwatchNetwork).toHaveBeenCalledTimes(1);
  });
});
