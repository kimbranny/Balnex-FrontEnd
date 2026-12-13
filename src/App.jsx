import { useEffect, useMemo, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useConnectSheet } from "./components/WalletSheet";
import WalletMenu from "./components/WalletMenu";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  AuthorityType,
  createAssociatedTokenAccountInstruction,
  createInitializeMintInstruction,
  createMintToCheckedInstruction,
  createSetAuthorityInstruction,
  getAssociatedTokenAddressSync,
  getMinimumBalanceForRentExemptMint,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction } from "@solana/web3.js";
import { useToast } from "./components/Toast";
import { CLUSTER, IPFS_GATEWAY } from "./config";
import { useMetadataStorage } from "./lib/useMetadataStorage";
import { explorerAddress, explorerTx, friendlyError, saveLocalToken, shorten } from "./lib/utils";
import { useWalletTokens } from "./lib/useWalletTokens";
import Liquidity from "./pages/Liquidity";
import LaunchCard from "./components/LaunchCard";
import { getActiveLaunch, startLaunch, useActiveLaunch } from "./lib/launch";
import { acquireGlobalLock, reconcileOnLoad, releaseReservation, setLifecycleSigner } from "./lib/lifecycleClient";
import LockAuthNotice from "./components/LockAuthNotice";
import { createMetadataInstruction, readMetadata } from "./lib/metadata";
import { dataUrlToImage, markUploadUsed, metadataDropProblem, prepareMetadata, validateImage, verifyTokenMetadata } from "./lib/tokenMetadata";
import { MAX_NAME_BYTES, MAX_SYMBOL_BYTES } from "./lib/metadataCodec";
import { getBuild } from "./lib/buildInfo";
import SocialsStep, { SocialIcon } from "./components/SocialsStep";
import { EMPTY_SOCIALS, SOCIAL_FIELDS, normalizeSocials } from "./lib/socialLinks";
import { checkCreationBalance, fetchCreationCosts } from "./lib/creationCost";
import { lamportsToSolText } from "./lib/solAmount";
import { useSolBalance } from "./lib/useSolBalance";
import Manage from "./pages/Manage";
import Trending from "./pages/Trending";
import EcosystemTools from "./pages/EcosystemTools";
import ToolsMenuGroup from "./components/tools/ToolsMenuGroup";
import { useHashRoute } from "./lib/useHashRoute";
import { assertExpectedNetwork } from "./lib/network";
import { signSendConfirm } from "./lib/txRunner";
import {
  ATTEMPTS_EVENT,
  getAttemptToShow,
  getUnresolvedAttempt,
  removeAttempt,
  resolveAttempt,
  submitAndVerifyToken,
  updateAttempt,
} from "./lib/tokenCreation";
import TokenAttemptPanel from "./components/TokenAttemptPanel";
import NetworkBanner from "./components/NetworkBanner";

const MAX_U64 = 18446744073709551615n;

const NAVIGATION = [
  { id: "create", label: "Create Token", icon: "＋" },
  { id: "tokens", label: "My Tokens", icon: "◉" },
  { id: "liquidity", label: "Liquidity", icon: "◈" },
  { id: "trending", label: "Trending", icon: "↗" },
  { id: "tools", label: "Tools", icon: "✦" },
  { id: "help", label: "Help", icon: "?" },
];

const BUILD = getBuild();
const STEPS = ["Details", "Socials", "Authorities", "Review"];

const FAQS = [
  {
    question: "What is BALNEX?",
    answer:
      "BALNEX is a Solana token launcher. You can create an SPL token, control its authorities, create a Raydium liquidity pool and manage liquidity from one place.",
  },
  {
    question: "Do I need a wallet?",
    answer: "Yes. A Solana wallet such as Phantom is required to approve every transaction. BALNEX never sees your recovery phrase.",
  },
  {
    question: "What are mint and freeze authorities?",
    answer:
      "Mint authority controls whether more tokens can ever be created. Freeze authority controls whether token accounts can be frozen. Revoking them is permanent and signals to buyers that the supply and balances can't be changed.",
  },
  {
    question: "What is token supply and decimals?",
    answer: "Supply is how many tokens are created at launch. Decimals set how finely a token can be divided; 9 is the Solana standard.",
  },
  {
    question: "Which network am I on?",
    answer:
      "BALNEX runs on Solana Devnet by default, where tokens have no real value. Mainnet can be enabled by the site owner with an environment setting.",
  },
  {
    question: "Why doesn't my token name show in Phantom or explorers?",
    answer:
      "New tokens get on-chain metadata with your name and symbol, so wallets and explorers can display them. When the site has image hosting set up, your logo and description are uploaded to IPFS and linked from that metadata too; otherwise they appear inside BALNEX only. Tokens created before this update have no metadata.",
  },
  {
    question: "What is Raydium liquidity?",
    answer:
      "A liquidity pool lets people swap your token for SOL. You deposit both sides to create it, and can manage or withdraw it from the Liquidity page once the pool is confirmed on-chain.",
  },
];

const GUIDE = [
  ["Connect your wallet", "Use the button in the top right to connect Phantom."],
  ["Enter token details", "Choose a name, symbol, supply and optional logo."],
  ["Set authorities", "Decide whether to keep or revoke mint and freeze authority."],
  ["Create the token", "Review, then approve the transaction in your wallet."],
  ["Create a pool", "Pair part of your supply with SOL on Raydium."],
  ["Manage liquidity", "Once your pool is confirmed on-chain, manage and withdraw liquidity from the Liquidity page."],
];

export default function App() {
  const { connection } = useConnection();
  const { publicKey, connected, signTransaction, signMessage } = useWallet();
  const { open: openConnect } = useConnectSheet();
  const notify = useToast();
  const walletTokens = useWalletTokens();

  // One unfinished launch per wallet (per network). See lib/launch.js.
  const walletAddress = publicKey ? publicKey.toBase58() : "";

  // The connected wallet authorises launch-lock updates by signing a MESSAGE (never a transaction). Waiting updates are retried
  // only by the person (the "Authorise now" button), never by an automatic prompt.
  useEffect(() => {
    setLifecycleSigner(
      walletAddress && typeof signMessage === "function"
        ? {
            wallet: walletAddress,
            signMessage,
            readBlockHeight: () => connection.getBlockHeight("confirmed"),
            // A withdrawal is only reported to the lock once it is finalized; until then no prompt opens.
            isFinalized: async (signature) => {
              const { value } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
              return value?.[0]?.confirmationStatus === "finalized";
            },
          }
        : walletAddress
          ? { wallet: walletAddress, signMessage: null }
          : null
    );
    // If the shared lock is waiting on this wallet's pending operation (e.g. a withdrawal that has finalized since), let the server
    // settle it from the chain. Unsigned; the server applies only what the chain proves.
    if (walletAddress) reconcileOnLoad(walletAddress).catch(() => {});
  }, [walletAddress, signMessage, connection]);
  const launch = useActiveLaunch(walletAddress);
  const creatingRef = useRef(false);
  const prevLaunch = useRef(null);

  // Token-creation attempt that still needs attention (unresolved, or finished but not verified).
  // Stored in this browser by lib/tokenCreation.js; see that file for the status meanings.
  const [attemptTick, setAttemptTick] = useState(0);
  const [rechecking, setRechecking] = useState(false);
  useEffect(() => {
    const bump = () => setAttemptTick((t) => t + 1);
    window.addEventListener(ATTEMPTS_EVENT, bump);
    return () => window.removeEventListener(ATTEMPTS_EVENT, bump);
  }, []);
  const shownAttempt = useMemo(() => (walletAddress ? getAttemptToShow(walletAddress) : null), [walletAddress, attemptTick]);

  // When a launch ends (completed or abandoned), drop the old "token created" screen so
  // Create Token is available again.
  useEffect(() => {
    if (prevLaunch.current && !launch) setCreatedToken(null);
    prevLaunch.current = launch;
  }, [launch]);

  // The current page lives in the URL hash (#/create, #/tools/swap, ...) so refresh,
  // back/forward and deep links work. See src/lib/router.js.
  const { route, navigate: goTo } = useHashRoute();
  const page = route.page;
  const [menuOpen, setMenuOpen] = useState(false);
  const [liquidityMint, setLiquidityMint] = useState("");

  // Create-token form
  const [createStep, setCreateStep] = useState(1);
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [supply, setSupply] = useState("1000000000");
  const [decimals, setDecimals] = useState("9");
  const [mintAuthority, setMintAuthority] = useState("revoke");
  const [freezeAuthority, setFreezeAuthority] = useState("revoke");
  // Update authority controls on-chain metadata. Defaults to RETAIN (never revoked silently).
  const [updateAuthority, setUpdateAuthority] = useState("retain");
  const [image, setImage] = useState(null);
  // Optional social links (step 2). Kept here so they survive Back/Continue; errors are shown after a field is left
  // or Continue is pressed.
  const [socials, setSocials] = useState(EMPTY_SOCIALS);
  const [socialErrors, setSocialErrors] = useState({});
  const [creationCosts, setCreationCosts] = useState(null);
  const [creationCostsError, setCreationCostsError] = useState("");
  const { lamports: walletLamports, error: balanceError, loading: balanceLoading, refresh: retryBalance } = useSolBalance();

  // Set when the form was pre-filled from a trending token ("Create Similar Token").
  const [inspiration, setInspiration] = useState(null);

  // Creation result
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [createProgress, setCreateProgress] = useState("");
  const [uploadFailed, setUploadFailed] = useState(false);
  const storageState = useMetadataStorage();
  const skipUploadRef = useRef(false);
  const [createdToken, setCreatedToken] = useState(null);

  const [faqOpen, setFaqOpen] = useState(null);

  // Close the menu with Escape and stop the page scrolling behind it.
  useEffect(() => {
    if (!menuOpen) return undefined;
    const onKey = (event) => event.key === "Escape" && setMenuOpen(false);
    window.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [menuOpen]);

  function navigate(destination, tool = null) {
    goTo(destination, tool);
    setMenuOpen(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function handleImage(event) {
    const file = event.target.files?.[0];
    if (!file) return;

    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      notify("Please upload a PNG, JPG or WEBP image.", "error");
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      notify("Please choose an image smaller than 2MB.", "error");
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      // The declared type can't be trusted: check the file's real contents before accepting it.
      try {
        const bytes = dataUrlToImage(reader.result);
        const problem = validateImage(bytes);
        if (problem) {
          notify(problem, "error");
          return;
        }
      } catch (err) {
        notify(err.message, "error");
        return;
      }
      setImage(reader.result);
    };
    reader.readAsDataURL(file);
  }

  // Returns an error message, or "" when the details are valid.
  function validateDetails() {
    if (!name.trim() || !symbol.trim() || !supply || Number(supply) <= 0) {
      return "Enter a token name, symbol and a supply greater than zero.";
    }
    if (
      inspiration &&
      name.trim().toLowerCase() === inspiration.name.toLowerCase() &&
      symbol.trim().toLowerCase() === inspiration.symbol.toLowerCase()
    ) {
      return `Change the name or symbol. Your token can't use exactly the same name and symbol as ${inspiration.name}, or it could be mistaken for it.`;
    }
    if (new TextEncoder().encode(name.trim()).length > MAX_NAME_BYTES) {
      return `Token name can be at most ${MAX_NAME_BYTES} bytes (about ${MAX_NAME_BYTES} letters) so it fits on-chain metadata.`;
    }
    if (new TextEncoder().encode(symbol).length > MAX_SYMBOL_BYTES) {
      return `Token symbol can be at most ${MAX_SYMBOL_BYTES} characters.`;
    }
    if (!/^\d+$/.test(supply) || !Number.isSafeInteger(Number(supply))) {
      return "Please enter a whole-number token supply within the supported limit.";
    }
    if (BigInt(supply) * 10n ** BigInt(decimals) > MAX_U64) {
      return "That supply is too large for the chosen decimals. Lower the supply or the decimals.";
    }
    return "";
  }

  function goToStep(step) {
    setCreateStep(step);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function continueFromDetails() {
    const problem = validateDetails();
    if (problem) {
      notify(problem, "error");
      return;
    }
    goToStep(2);
  }

  // Socials: nothing is required, but anything typed must be a valid link before the person can move on.
  function changeSocial(key, value) {
    setSocials((prev) => ({ ...prev, [key]: value }));
    setSocialErrors((prev) => (prev[key] ? { ...prev, [key]: undefined } : prev));
  }
  function blurSocial(key) {
    const checked = normalizeSocials({ [key]: socials[key] });
    setSocialErrors((prev) => ({ ...prev, [key]: checked.errors[key] }));
  }
  function continueFromSocials() {
    const checked = normalizeSocials(socials);
    setSocialErrors(checked.errors);
    if (checked.hasErrors) {
      notify("Fix the highlighted link, or clear it, to continue.", "error");
      return;
    }
    // Store the cleaned-up form of each link (for example a missing https:// added) so the review shows what is published.
    setSocials((prev) => ({ ...prev, ...Object.fromEntries(Object.keys(prev).map((k) => [k, checked.links[k] || ""])) }));
    goToStep(3);
  }

  // Live cost of the creation transaction (account rent from the network). Read when the review opens.
  useEffect(() => {
    if (createStep !== 4) return undefined;
    let cancelled = false;
    setCreationCostsError("");
    fetchCreationCosts(connection)
      .then((c) => !cancelled && setCreationCosts(c))
      .catch(() => {
        if (!cancelled) {
          setCreationCosts(null);
          setCreationCostsError("Couldn't read the current network costs. Your wallet will show the exact amount before you approve.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [createStep, connection]);
  const balanceCheck = connected ? checkCreationBalance({ balanceLamports: walletLamports, costs: creationCosts, format: lamportsToSolText }) : { ok: true };

  async function createToken() {
    const problem = validateDetails();
    if (problem) {
      notify(problem, "error");
      goToStep(1);
      return;
    }
    // Same rule as the Socials step, re-applied here so no other route into this handler can send an invalid link.
    const socialCheck = normalizeSocials(socials);
    if (socialCheck.hasErrors) {
      setSocialErrors(socialCheck.errors);
      notify("One of the social links isn't valid. Fix or clear it first.", "error");
      goToStep(2);
      return;
    }
    const socialLinks = socialCheck.links;
    const hasLinks = socialCheck.count > 0;

    if (!connected || !publicKey) {
      notify("Please connect your Phantom wallet first.", "error");
      openConnect();
      return;
    }

    if (!signTransaction) {
      notify("Your wallet can't sign transactions. Please reconnect Phantom.", "error");
      return;
    }

    if (createdToken) {
      notify("This token has already been created.", "info");
      return;
    }

    // Launch lock, enforced here in application logic (not just by hiding the button).
    // Read straight from storage so a stale render can't bypass it.
    const pending = getActiveLaunch(publicKey.toBase58());
    if (pending) {
      notify("Finish or abandon your current launch before creating another token.", "error");
      navigate("create");
      return;
    }
    // A previous attempt that may still land (or is awaiting verification) must be settled first,
    // otherwise a retry could create a second token. Read straight from storage.
    if (getUnresolvedAttempt(publicKey.toBase58())) {
      notify("A previous token creation is still unresolved. Recheck it below before creating another.", "error");
      navigate("create");
      return;
    }
    if (creatingRef.current) return;
    creatingRef.current = true;

    // Global single-token lock (Devnet): taken BEFORE anything is built, uploaded or signed. If another launch is
    // unresolved, or the shared lock can't be reached, nothing starts.
    let lockHeld = false;
    try {
      const lock = await acquireGlobalLock(publicKey.toBase58());
      if (!lock.ok) {
        creatingRef.current = false;
        notify(lock.message, "error");
        return;
      }
      lockHeld = lock.enforced === true;
    } catch {
      creatingRef.current = false;
      notify("The shared launch lock couldn't be checked, so a new launch wasn't started.", "error");
      return;
    }

    setIsCreating(true);
    setCreateError("");
    setUploadFailed(false);
    setCreateProgress("");

    try {
      // Refuse to build anything if the RPC endpoint is on a different cluster than configured.
      await assertExpectedNetwork(connection);

      // SOL check, redone on fresh data right before anything is built or uploaded: the wallet must cover the rent
      // and fees of this transaction. If the live costs can't be read, the wallet and network simulation stay the guard.
      {
        let costs = null;
        try {
          costs = await fetchCreationCosts(connection);
        } catch {
          costs = null;
        }
        const freshBalance = await connection.getBalance(publicKey, "confirmed");
        const gate = checkCreationBalance({ balanceLamports: freshBalance, costs, format: lamportsToSolText });
        if (!gate.ok) {
          const stop = new Error(gate.message);
          stop.details = { preformatted: true };
          throw stop;
        }
      }

      // Upload the logo and metadata BEFORE the transaction, so the URI is part of the same mint transaction
      // (the metadata is created together with the token and never has to be overwritten). Nothing here
      // touches the wallet. If storage fails the creation stops, unless the person chooses to continue without.
      let metadataUri = "";
      let metadataUploadKey = "";
      let logoUri = "";
      const skipUpload = skipUploadRef.current;
      skipUploadRef.current = false;
      if (storageState !== "off" && !skipUpload && (image || description.trim() || hasLinks)) {
        try {
          const prepared = await prepareMetadata(
            { image, name: name.trim(), symbol, description, socials: socialLinks },
            { gateway: IPFS_GATEWAY },
            { onProgress: setCreateProgress }
          );
          metadataUri = prepared.uri;
          metadataUploadKey = prepared.cacheKey;
          logoUri = prepared.imageUri;
        } catch (uploadErr) {
          console.warn("Metadata upload failed:", uploadErr);
          setUploadFailed(true);
          const failure = new Error(`${uploadErr?.message || "The upload failed."} Nothing was created and your wallet wasn't asked to sign. Try again, or create the token without a stored logo.`);
          failure.details = { preformatted: true };
          throw failure;
        }
      }
      setCreateProgress("");

      // Generate a new mint account for this token.
      const mintKeypair = Keypair.generate();

      // Convert the whole-number supply into the smallest token units.
      const tokenDecimals = Number(decimals);
      const baseUnits = BigInt(supply) * 10n ** BigInt(tokenDecimals);

      // Derive the associated token account owned by the connected wallet.
      const associatedTokenAccount = getAssociatedTokenAddressSync(
        mintKeypair.publicKey,
        publicKey,
        false,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      );

      // Calculate the rent needed to create the mint account.
      const mintRent = await getMinimumBalanceForRentExemptMint(connection);

      // Get a recent blockhash for the transaction.
      const latestBlockhash = await connection.getLatestBlockhash("confirmed");

      // Build the token creation transaction.
      const transaction = new Transaction();
      transaction.feePayer = publicKey;
      transaction.recentBlockhash = latestBlockhash.blockhash;

      // 1. Create the mint account.
      transaction.add(
        SystemProgram.createAccount({
          fromPubkey: publicKey,
          newAccountPubkey: mintKeypair.publicKey,
          space: MINT_SIZE,
          lamports: mintRent,
          programId: TOKEN_PROGRAM_ID,
        })
      );

      // 2. Initialize the mint and apply the selected freeze authority.
      transaction.add(
        createInitializeMintInstruction(
          mintKeypair.publicKey,
          tokenDecimals,
          publicKey,
          freezeAuthority === "retain" ? publicKey : null,
          TOKEN_PROGRAM_ID
        )
      );

      // 3. Create the wallet's associated token account.
      transaction.add(
        createAssociatedTokenAccountInstruction(
          publicKey,
          associatedTokenAccount,
          publicKey,
          mintKeypair.publicKey,
          TOKEN_PROGRAM_ID,
          ASSOCIATED_TOKEN_PROGRAM_ID
        )
      );

      // 4. Mint the complete initial supply to the connected wallet.
      transaction.add(
        createMintToCheckedInstruction(
          mintKeypair.publicKey,
          associatedTokenAccount,
          publicKey,
          baseUnits,
          tokenDecimals,
          [],
          TOKEN_PROGRAM_ID
        )
      );

      // 4b. Attach on-chain Metaplex metadata (name + symbol) and apply the Update Authority
      // choice. Placed BEFORE the mint-authority revoke because creating metadata needs the
      // mint authority to sign. If the network can't simulate it, we drop just this
      // instruction below so token creation itself never breaks.
      let metadataInstruction = null;
      try {
        metadataInstruction = createMetadataInstruction({
          mint: mintKeypair.publicKey,
          owner: publicKey,
          name: name.trim(),
          symbol,
          uri: metadataUri,
          isMutable: updateAuthority !== "revoke",
        });
        transaction.add(metadataInstruction);
      } catch (metaErr) {
        console.warn("Metadata instruction not built:", metaErr);
        metadataInstruction = null;
      }

      // 5. Revoke mint authority if the user selected that option.
      if (mintAuthority === "revoke") {
        transaction.add(
          createSetAuthorityInstruction(
            mintKeypair.publicKey,
            publicKey,
            AuthorityType.MintTokens,
            null,
            [],
            TOKEN_PROGRAM_ID
          )
        );
      }

      // Check the full transaction on the network before asking Phantom to sign.
      let metadataAttached = Boolean(metadataInstruction);
      if (metadataInstruction) {
        try {
          const sim = await connection.simulateTransaction(new VersionedTransaction(transaction.compileMessage()), {
            sigVerify: false,
            replaceRecentBlockhash: true,
            commitment: "confirmed",
          });
          if (sim.value.err) {
            console.warn("Simulation with metadata failed; creating without metadata.", sim.value.err, sim.value.logs);
            const blocked = metadataDropProblem({ mintAuthority });
            if (blocked) throw Object.assign(new Error(blocked), { details: { preformatted: true, submitted: false } });
            transaction.instructions = transaction.instructions.filter((ix) => ix !== metadataInstruction);
            metadataAttached = false;
            notify(
              metadataUri
                ? "On-chain metadata couldn't be attached on this network, so the token is created without it. Your uploaded logo is not linked to the token."
                : "On-chain metadata couldn't be attached on this network, so the token is created without it.",
              "info"
            );
            metadataUri = "";
          }
        } catch (simErr) {
          if (simErr?.details?.preformatted) throw simErr; // the metadata-drop stop above, not an RPC problem
          console.warn("Simulation unavailable; keeping metadata instruction.", simErr);
        }
      }

      // Sign the new mint account with its generated keypair.
      transaction.partialSign(mintKeypair);

      const walletBase58 = publicKey.toBase58();
      const mintBase58 = mintKeypair.publicKey.toBase58();
      const attemptFields = {
        wallet: walletBase58,
        mint: mintBase58,
        tokenAccount: associatedTokenAccount.toBase58(),
        name: name.trim(),
        symbol,
        supply,
        decimals: tokenDecimals,
        mintRevoked: mintAuthority === "revoke",
        freezeRevoked: freezeAuthority === "revoke",
        metadataAttached,
        updateRevoked: metadataAttached && updateAuthority === "revoke",
        metadataUri,
      };

      // Sign, submit, confirm and verify the mint through the shared runner. A recovery record is
      // saved before the broadcast; any uncertain outcome keeps it and is reported as uncertain.
      const { signature } = await submitAndVerifyToken({
        connection,
        transaction,
        signTransaction,
        signSendConfirm,
        attemptFields,
        blockhash: latestBlockhash.blockhash,
        programId: TOKEN_PROGRAM_ID.toBase58(),
        mintKey: mintKeypair.publicKey,
        toKey: (value) => new PublicKey(value),
      });

      // Check the metadata account and the file its URI points to. Informational: the mint is already verified,
      // so a problem here is reported, never hidden and never turned into a failed creation.
      let metadataCheck = null;
      if (metadataAttached) {
        setCreateProgress("Checking the token metadata…");
        metadataCheck = await verifyTokenMetadata(
          {
            mint: mintKeypair.publicKey.toBase58(),
            expected: { name: name.trim(), symbol, uri: metadataUri, image: logoUri || undefined, isMutable: updateAuthority !== "revoke", socials: metadataUri && hasLinks ? socialLinks : undefined },
          },
          { readMetadata: (m) => readMetadata(connection, m) }
        );
        setCreateProgress("");
        if (metadataUploadKey) markUploadUsed(metadataUploadKey, mintKeypair.publicKey.toBase58());
      }

      const token = {
        mint: mintKeypair.publicKey.toBase58(),
        tokenAccount: associatedTokenAccount.toBase58(),
        signature,
        name: name.trim(),
        symbol,
        description,
        supply,
        decimals: tokenDecimals,
        mintRevoked: mintAuthority === "revoke",
        freezeRevoked: freezeAuthority === "revoke",
        metadataAttached,
        metadataUri,
        metadataCheck,
        updateRevoked: metadataAttached && updateAuthority === "revoke",
        // Links are "published" only if the metadata file carrying them was uploaded AND attached on-chain.
        socials: hasLinks ? socialLinks : null,
        socialsPublished: hasLinks && Boolean(metadataUri) && metadataAttached,
        image,
        createdAt: Date.now(),
      };

      finishCreation(token);
    } catch (error) {
      console.error("Token creation error:", error);
      // Classified messages and a confirmed cluster mismatch keep their own wording
      // (friendlyError would rewrite them).
      const message = error?.details?.preformatted || error?.details?.networkMismatch ? error.message : friendlyError(error);
      setCreateError(message);
      notify(message, "error");
      // Give the reservation back ONLY when no creation transaction could have landed. If one may have, the lock stays
      // (it expires on its own only while empty) until the attempt is settled.
      if (lockHeld && !getUnresolvedAttempt(publicKey.toBase58())) releaseReservation();
    } finally {
      creatingRef.current = false;
      setIsCreating(false);
      setCreateProgress("");
    }
  }

  // Runs only once the mint is verified on-chain: remember it locally, lock the wallet to this
  // launch, and go straight to Create Pool.
  function finishCreation(token) {
    // Remember name/symbol locally (the logo is too large for localStorage).
    saveLocalToken({
      mint: token.mint,
      name: token.name,
      symbol: token.symbol,
      decimals: token.decimals,
      supply: token.supply,
      metadataUri: token.metadataUri || "",
      createdAt: token.createdAt,
    });

    startLaunch({
      wallet: publicKey.toBase58(),
      mint: token.mint,
      name: token.name,
      symbol: token.symbol,
      signature: token.signature,
      decimals: token.decimals,
    });

    setCreatedToken(token);
    notify("Token created. Now create its liquidity pool.", "success");
    // The Liquidity page opens right away, so the metadata outcome is reported here as well.
    if (token.metadataAttached && token.metadataCheck) {
      if (token.metadataCheck.state === "verified") {
        notify(token.metadataUri ? "Logo and metadata verified on-chain." : "Name and symbol verified on-chain. No logo was stored.", "success");
      } else {
        notify(`Metadata check: ${token.metadataCheck.problems.join(" ")}`, "error");
      }
    } else if (!token.metadataAttached) {
      notify("The token was created without on-chain metadata, so wallets won't show its name or logo.", "error");
    }
    if (token.socials) {
      if (token.socialsPublished && token.metadataCheck?.state === "verified") {
        notify("Your social links are saved in the token's metadata and were verified.", "success");
      } else if (token.socialsPublished) {
        notify("Your social links were uploaded with the token's metadata, but couldn't be verified yet. Check again later.", "info");
      } else {
        notify("Your social links were NOT published: the metadata upload wasn't used, so the token has no links.", "error");
      }
    }
    walletTokens.refresh();
    openLiquidity(token.mint);
  }

  // Manual recheck of a saved attempt (never creates or sends anything).
  async function recheckAttempt(attempt) {
    if (rechecking) return;
    setRechecking(true);
    try {
      const result = await resolveAttempt(connection, attempt, {
        programId: TOKEN_PROGRAM_ID.toBase58(),
        toKey: (value) => new PublicKey(value),
      });
      updateAttempt(attempt.wallet, attempt.mint, { status: result.status, problems: result.problems });
      if (result.status === "verified") {
        let metadataCheck = null;
        if (attempt.metadataAttached) {
          metadataCheck = await verifyTokenMetadata(
            { mint: attempt.mint, expected: { name: attempt.name, symbol: attempt.symbol, uri: attempt.metadataUri || "", isMutable: !attempt.updateRevoked } },
            { readMetadata: (m) => readMetadata(connection, m) }
          );
        }
        finishCreation({
          metadataUri: attempt.metadataUri || "",
          metadataCheck,
          mint: attempt.mint,
          tokenAccount: attempt.tokenAccount,
          signature: attempt.signature,
          name: attempt.name,
          symbol: attempt.symbol,
          description: "",
          supply: attempt.supply,
          decimals: attempt.decimals,
          mintRevoked: attempt.mintRevoked,
          freezeRevoked: attempt.freezeRevoked,
          metadataAttached: attempt.metadataAttached,
          updateRevoked: attempt.updateRevoked,
          image: null,
          createdAt: attempt.createdAt,
        });
      } else {
        notify(result.message, result.status === "mismatch" ? "error" : "info");
      }
    } catch (err) {
      console.warn("Recheck failed:", err);
      notify("Couldn't check the chain right now. Your transaction details are saved; try again in a moment.", "error");
    } finally {
      setRechecking(false);
    }
  }

  function resetForm() {
    setName("");
    setSymbol("");
    setDescription("");
    setSupply("1000000000");
    setDecimals("9");
    setMintAuthority("revoke");
    setFreezeAuthority("revoke");
    setUpdateAuthority("retain");
    setImage(null);
    setSocials(EMPTY_SOCIALS);
    setSocialErrors({});
    setInspiration(null);
    setCreatedToken(null);
    setCreateError("");
    setCreateStep(1);
    navigate("create");
  }

  // Trending -> Create Similar Token: pre-fills the real creation form. The original
  // token's mint address is never copied; the user launches a new, independent token.
  function createSimilar(payload) {
    setName(payload.name);
    setSymbol(payload.symbol);
    setDescription(payload.description);
    setImage(payload.image);
    setSocials(EMPTY_SOCIALS);
    setSocialErrors({});
    setInspiration({
      name: payload.name,
      symbol: payload.symbol,
      url: payload.source.url,
      imageRequested: payload.imageRequested,
    });
    setCreatedToken(null);
    setCreateError("");
    setCreateStep(1);
    navigate("create");

    if (payload.imageRequested && !payload.image) {
      notify("Details copied. The logo couldn't be copied automatically, so upload your own.", "info");
    } else {
      notify("Details copied. Edit anything before you launch.", "success");
    }
  }

  function startBlank() {
    setName("");
    setSymbol("");
    setDescription("");
    setImage(null);
    setSocials(EMPTY_SOCIALS);
    setSocialErrors({});
    setInspiration(null);
  }

  function openLiquidity(mint) {
    setLiquidityMint(mint);
    navigate("liquidity");
  }

  const ticker = symbol ? `$${symbol}` : "";
  const reviewSocials = normalizeSocials(socials);
  const reviewLinks = SOCIAL_FIELDS.filter((f) => reviewSocials.links[f.key]);

  return (
    <div className="app">
      {/* HEADER */}
      <header className="navbar">
        <div className="nav-left">
          <button
            className="menu-toggle"
            onClick={() => setMenuOpen((open) => !open)}
            aria-label={menuOpen ? "Close navigation" : "Open navigation"}
            aria-expanded={menuOpen}
            aria-controls="main-menu"
            type="button"
          >
            <span className={menuOpen ? "burger open" : "burger"} aria-hidden="true" />
          </button>

          <button className="brand" onClick={() => navigate("create")} type="button" aria-label="BALNEX home">
            <span className="brand-b" aria-hidden="true">B</span>
            <span aria-hidden="true">ALNEX</span>
          </button>
        </div>

        <nav className="top-links" aria-label="Primary">
          {NAVIGATION.map((item) => (
            <button
              key={item.id}
              type="button"
              className={page === item.id ? "top-link active" : "top-link"}
              onClick={() => navigate(item.id)}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="nav-right">
          <span className="network-badge">{CLUSTER}</span>
          <WalletMenu />
        </div>
      </header>

      {/* MENU: a persistent sidebar on desktop, a slide-in drawer on small screens (same items, same handlers) */}
      {menuOpen && <div className="menu-backdrop" onClick={() => setMenuOpen(false)} />}
          <nav className={menuOpen ? "nav-links open" : "nav-links"} id="main-menu" aria-label="Menu">
            <div className="menu-heading">NAVIGATION</div>
            {NAVIGATION.map((item) => (
              <button
                key={item.id}
                type="button"
                className={page === item.id ? "nav-item selected" : "nav-item"}
                aria-current={page === item.id ? "page" : undefined}
                onClick={() => navigate(item.id)}
              >
                <span className="nav-icon">{item.icon}</span>
                {item.label}
                <span className="nav-arrow">›</span>
              </button>
            ))}
            <ToolsMenuGroup route={route} onNavigate={navigate} />
            <div className="menu-footer">BALNEX · SOLANA · {CLUSTER.toUpperCase()}</div>
          </nav>

      <main className="main">
        <NetworkBanner />
        <LockAuthNotice />

        {/* CREATE TOKEN */}
        {page === "create" && launch && (
          <section className="panel">
            <LaunchCard launch={launch} onContinue={() => openLiquidity(launch.mint)} />
          </section>
        )}

        {page === "create" && !launch && !createdToken && (
          <>
            <section className="intro">
              <div className="status">
                <span className="status-dot" />
                SOLANA TOKEN LAUNCHPAD
              </div>
              <h1>
                Launch your own<span> token.</span>
              </h1>
              <p>Create, secure and list a Solana token in minutes.</p>
            </section>

            {shownAttempt && (
              <section className="panel">
                <TokenAttemptPanel
                  attempt={shownAttempt}
                  busy={rechecking}
                  onRecheck={() => recheckAttempt(shownAttempt)}
                  onDismiss={() => removeAttempt(shownAttempt.wallet, shownAttempt.mint)}
                />
              </section>
            )}

            <section className="panel guided-panel">
              <div className="guided-progress">
                <div className="guided-progress-meta">
                  <span>
                    STEP {createStep} OF {STEPS.length}
                  </span>
                  <span>{STEPS[createStep - 1].toUpperCase()}</span>
                </div>
                <div className="guided-progress-track">
                  <span style={{ width: `${(createStep / STEPS.length) * 100}%` }} />
                </div>
                <div className="guided-step-labels">
                  {STEPS.map((label, index) => (
                    <span key={label} className={createStep >= index + 1 ? "current" : ""} aria-current={createStep === index + 1 ? "step" : undefined}>
                      {label}
                      {label === "Socials" && <em className="optional-tag">optional</em>}
                    </span>
                  ))}
                </div>
              </div>

              {createStep === 1 && (
                <div className="guided-step">
                  <div className="section-heading">
                    <span>01</span> Token details
                  </div>
                  <p className="step-description">Give your token an identity and set its supply.</p>

                  {inspiration && (
                    <div className="notice inspiration">
                      <span className="notice-icon">✦</span>
                      <div>
                        <strong>
                          Inspired by {inspiration.name} (${inspiration.symbol})
                        </strong>
                        <p>
                          This creates a brand-new token with its own mint address. It isn't {inspiration.name} and
                          won't share its price, holders or liquidity. Everything below is editable
                          {inspiration.imageRequested && !image ? " — the logo couldn't be copied, so upload your own" : ""}.
                        </p>
                        <div className="inspiration-actions">
                          {inspiration.url && (
                            <a href={inspiration.url} target="_blank" rel="noopener noreferrer">
                              View original ↗
                            </a>
                          )}
                          <button type="button" className="text-button" onClick={startBlank}>
                            Start blank
                          </button>
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="field">
                    <label htmlFor="token-name">Token name *</label>
                    <input
                      id="token-name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="e.g. My Project Token"
                      maxLength={32}
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="token-symbol">Token symbol *</label>
                    <input
                      id="token-symbol"
                      value={ticker}
                      onChange={(e) => setSymbol(e.target.value.replace(/\$/g, "").toUpperCase())}
                      placeholder="$TOKEN"
                      maxLength={11}
                      autoCapitalize="characters"
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="token-description">Description</label>
                    <textarea
                      id="token-description"
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder="Tell people about your project…"
                      rows={3}
                      maxLength={500}
                    />
                    <small className="helper">{description.length}/500</small>
                  </div>

                  <div className="field">
                    <label htmlFor="token-logo">Token logo</label>
                    <label className="upload" htmlFor="token-logo">
                      {image ? (
                        <>
                          <img src={image} alt="Token logo preview" />
                          <strong>Change image</strong>
                        </>
                      ) : (
                        <>
                          <span className="upload-icon">↑</span>
                          <strong>Upload your token logo</strong>
                          <small>PNG, JPG or WEBP · max 2MB</small>
                        </>
                      )}
                    </label>
                    <input id="token-logo" type="file" accept="image/png,image/jpeg,image/webp" onChange={handleImage} hidden />
                    <small className="helper">
                      {storageState !== "off"
                        ? "Your logo is uploaded to IPFS when you create the token and linked from the token's on-chain metadata, so wallets and explorers can show it."
                        : "Logo hosting isn't set up on this site, so your logo is only a preview inside BALNEX. It is not saved and wallets won't show it."}
                    </small>
                  </div>

                  <div className="two-fields">
                    <div className="field">
                      <label htmlFor="supply">Total supply *</label>
                      <input
                        id="supply"
                        type="number"
                        inputMode="numeric"
                        min="1"
                        step="1"
                        value={supply}
                        onChange={(e) => setSupply(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="decimals">Decimals</label>
                      <select id="decimals" value={decimals} onChange={(e) => setDecimals(e.target.value)}>
                        <option value="9">9</option>
                        <option value="6">6</option>
                        <option value="2">2</option>
                        <option value="0">0</option>
                      </select>
                    </div>
                  </div>

                  <button className="primary" type="button" onClick={continueFromDetails}>
                    Continue <span>→</span>
                  </button>
                </div>
              )}

              {createStep === 2 && (
                <div className="guided-step">
                  <div className="section-heading">
                    <span>02</span> Social links <em className="optional-tag">optional</em>
                  </div>
                  <p className="step-description">Add where people can find your project. You can skip this step.</p>

                  <SocialsStep values={socials} errors={socialErrors} onChange={changeSocial} onBlurField={blurSocial} />

                  <div className="notice">
                    <span className="notice-icon">ⓘ</span>
                    <div>
                      <strong>How links are stored</strong>
                      <p>
                        Links are saved inside your token's metadata file when the token is created, and only if that
                        upload succeeds.{" "}
                        {updateAuthority === "revoke"
                          ? "You chose to revoke the update authority, so the links can't be changed afterwards."
                          : "Changing them later is only possible while you keep the update authority."}
                      </p>
                    </div>
                  </div>

                  <div className="guided-actions">
                    <button className="secondary-button" type="button" onClick={() => goToStep(1)}>
                      ← Back
                    </button>
                    <button className="primary" type="button" onClick={continueFromSocials}>
                      Continue <span>→</span>
                    </button>
                  </div>
                </div>
              )}

              {createStep === 3 && (
                <div className="guided-step">
                  <div className="section-heading">
                    <span>03</span> Authority settings
                  </div>
                  <p className="step-description">Choose whether to keep control of minting and freezing after launch.</p>

                  <div className="authority-setting">
                    <div className="authority-copy">
                      <label htmlFor="mint-authority">Revoke mint authority</label>
                      <p className="helper">
                        {mintAuthority === "revoke"
                          ? "Supply will be fixed. No one can mint more tokens."
                          : "You keep the ability to mint more tokens later."}
                      </p>
                    </div>
                    <label className="switch" htmlFor="mint-authority">
                      <input
                        id="mint-authority"
                        type="checkbox"
                        role="switch"
                        checked={mintAuthority === "revoke"}
                        onChange={(e) => setMintAuthority(e.target.checked ? "revoke" : "retain")}
                      />
                      <span className="switch-slider" />
                    </label>
                  </div>

                  <div className="authority-setting">
                    <div className="authority-copy">
                      <label htmlFor="freeze-authority">Revoke freeze authority</label>
                      <p className="helper">
                        {freezeAuthority === "revoke"
                          ? "Token accounts can never be frozen."
                          : "You keep the ability to freeze token accounts."}
                      </p>
                    </div>
                    <label className="switch" htmlFor="freeze-authority">
                      <input
                        id="freeze-authority"
                        type="checkbox"
                        role="switch"
                        checked={freezeAuthority === "revoke"}
                        onChange={(e) => setFreezeAuthority(e.target.checked ? "revoke" : "retain")}
                      />
                      <span className="switch-slider" />
                    </label>
                  </div>

                  <div className="authority-setting">
                    <div className="authority-copy">
                      <label htmlFor="update-authority">Revoke update authority</label>
                      <p className="helper">
                        {updateAuthority === "revoke"
                          ? "Name and symbol are locked permanently. You can never edit this token's metadata."
                          : "You keep the ability to change this token's metadata (name, symbol, URI)."}{" "}
                        Controls whether token metadata can be modified. Revoking this authority permanently locks
                        metadata changes where supported.
                      </p>
                    </div>
                    <label className="switch" htmlFor="update-authority">
                      <input
                        id="update-authority"
                        type="checkbox"
                        role="switch"
                        checked={updateAuthority === "revoke"}
                        onChange={(e) => setUpdateAuthority(e.target.checked ? "revoke" : "retain")}
                      />
                      <span className="switch-slider" />
                    </label>
                  </div>

                  <div className="notice">
                    <span className="notice-icon">ⓘ</span>
                    <div>
                      <strong>Choose carefully</strong>
                      <p>Revoking an authority is permanent once the transaction is confirmed.</p>
                    </div>
                  </div>

                  <div className="guided-actions">
                    <button className="secondary-button" type="button" onClick={() => goToStep(2)}>
                      ← Back
                    </button>
                    <button className="primary" type="button" onClick={() => goToStep(4)}>
                      Review <span>→</span>
                    </button>
                  </div>
                </div>
              )}

              {createStep === 4 && (
                <div className="guided-step">
                  <div className="section-heading">
                    <span>04</span> Review &amp; create
                  </div>
                  <p className="step-description">Check everything before you approve the transaction.</p>

                  <div className="launch-review">
                    <div className="review-group">
                      <div className="review-group-head">
                        <span>Token details</span>
                        <button type="button" className="text-button" disabled={isCreating} onClick={() => goToStep(1)}>
                          Edit
                        </button>
                      </div>
                      <div className="review-token">
                        {image ? <img src={image} alt="" /> : <span>{symbol.slice(0, 1) || "B"}</span>}
                        <div>
                          <strong>
                            {name} {ticker && `(${ticker})`}
                          </strong>
                          <small>{description || "No description added"}</small>
                        </div>
                      </div>
                      {inspiration && (
                        <div className="review-row">
                          <span>Inspired by</span>
                          <strong>New token, not {inspiration.name}</strong>
                        </div>
                      )}
                      <div className="review-row">
                        <span>Total supply</span>
                        <strong>{Number(supply || 0).toLocaleString()}</strong>
                      </div>
                      <div className="review-row">
                        <span>Decimals</span>
                        <strong>{decimals}</strong>
                      </div>
                      <div className="review-row">
                        <span>Network</span>
                        <strong>Solana {CLUSTER}</strong>
                      </div>
                    </div>

                    <div className="review-group">
                      <div className="review-group-head">
                        <span>
                          Social links <em className="optional-tag">optional</em>
                        </span>
                        <button type="button" className="text-button" disabled={isCreating} onClick={() => goToStep(2)}>
                          Edit
                        </button>
                      </div>
                      {reviewLinks.length === 0 ? (
                        <div className="review-row">
                          <span>Links</span>
                          <strong>None added</strong>
                        </div>
                      ) : (
                        <>
                          {reviewLinks.map((field) => (
                            <div className="review-row review-link" key={field.key}>
                              <span>
                                <SocialIcon name={field.key} /> {field.label}
                              </span>
                              <strong>{reviewSocials.links[field.key]}</strong>
                            </div>
                          ))}
                          <small className="helper">
                            {storageState === "off"
                              ? "Metadata storage isn't available on this site, so these links will NOT be published with the token."
                              : "Saved in the token's metadata file at creation. You'll see whether that worked right after."}
                            {updateAuthority === "revoke" ? " They can't be changed later because the update authority is being revoked." : ""}
                          </small>
                        </>
                      )}
                    </div>

                    <div className="review-group">
                      <div className="review-group-head">
                        <span>Authorities</span>
                        <button type="button" className="text-button" disabled={isCreating} onClick={() => goToStep(3)}>
                          Edit
                        </button>
                      </div>
                      <div className="review-row">
                        <span>Mint authority</span>
                        <strong>{mintAuthority === "revoke" ? "Revoke" : "Retain"}</strong>
                      </div>
                      <div className="review-row">
                        <span>Freeze authority</span>
                        <strong>{freezeAuthority === "revoke" ? "Revoke" : "Retain"}</strong>
                      </div>
                      <div className="review-row">
                        <span>Update authority</span>
                        <strong>{updateAuthority === "revoke" ? "Revoke" : "Retain"}</strong>
                      </div>
                    </div>

                    <div className="review-group">
                      <div className="review-group-head">
                        <span>Estimated cost to create</span>
                      </div>
                      {creationCosts ? (
                        <>
                          <div className="review-row">
                            <span>Token (mint) account rent</span>
                            <strong>{lamportsToSolText(creationCosts.mintRent)} SOL</strong>
                          </div>
                          <div className="review-row">
                            <span>Your token account rent</span>
                            <strong>{lamportsToSolText(creationCosts.tokenAccountRent)} SOL</strong>
                          </div>
                          <div className="review-row">
                            <span>Metadata account rent</span>
                            <strong>{lamportsToSolText(creationCosts.metadataRent)} SOL</strong>
                          </div>
                          <div className="review-row">
                            <span>Network fee (2 signatures)</span>
                            <strong>{lamportsToSolText(creationCosts.networkFee)} SOL</strong>
                          </div>
                          <div className="review-row review-total">
                            <span>Estimated total</span>
                            <strong>≈ {lamportsToSolText(creationCosts.total)} SOL</strong>
                          </div>
                          {connected && walletLamports !== null && (
                            <div className="review-row">
                              <span>Your balance</span>
                              <strong>{lamportsToSolText(walletLamports)} SOL</strong>
                            </div>
                          )}
                        </>
                      ) : (
                        <small className="helper">{creationCostsError || "Reading current network costs…"}</small>
                      )}
                      <small className="helper">
                        Rent for the metadata account is only charged when metadata is attached. Your wallet may add a small priority fee. No SOL is sent to a pool or a buyer in this step.
                      </small>
                    </div>
                  </div>

                  <div className="notice">
                    <span className="notice-icon">ⓘ</span>
                    <div>
                      <strong>Trading fee and first buy come later</strong>
                      <p>
                        BALNEX doesn't set a trading fee or make a first buy when it creates the token. Your initial
                        liquidity (the SOL you add to the pool) is entered in the next stage, Liquidity, with the same
                        SOL amount checks.
                      </p>
                    </div>
                  </div>

                  <div className="notice">
                    <span className="notice-icon">ⓘ</span>
                    <div>
                      <strong>One wallet approval</strong>
                      <p>
                        Phantom will ask you to approve one transaction that creates the token, creates your token
                        account and mints the full supply to you. Your wallet pays the network fee and account rent, including about 0.006 SOL for the on-chain metadata account.
                      </p>
                    </div>
                  </div>

                  {createError && (
                    <div className="notice notice-error" role="alert">
                      <div>
                        <strong>Creation failed</strong>
                        <p>{createError}</p>
                        {uploadFailed && (
                          <button
                            className="secondary-button compact"
                            type="button"
                            disabled={isCreating}
                            onClick={() => {
                              skipUploadRef.current = true;
                              createToken();
                            }}
                          >
                            {reviewSocials.count > 0 ? "Create without a stored logo or links" : "Create without a stored logo"}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  <div className="guided-actions">
                    <button className="secondary-button" type="button" disabled={isCreating} onClick={() => goToStep(3)}>
                      ← Back
                    </button>
                    <button className="primary create-final" type="button" disabled={isCreating || (connected && !balanceCheck.ok)} onClick={createToken}>
                      {isCreating ? (
                        <>
                          <span className="spinner" aria-hidden="true" /> {createProgress || "Waiting for confirmation…"}
                        </>
                      ) : connected ? (
                        <>
                          Create Token <span>→</span>
                        </>
                      ) : (
                        <>
                          Connect Wallet to Create <span>→</span>
                        </>
                      )}
                    </button>
                  </div>
                  {connected && !balanceCheck.ok && (
                    <small className="helper" role="status" data-testid="create-block-reason">
                      {balanceCheck.kind === "balance_unknown" && balanceError ? `Couldn't read your SOL balance: ${balanceError}` : balanceCheck.message}
                    </small>
                  )}
                  {connected && balanceCheck.kind === "balance_unknown" && balanceError && (
                    <button className="secondary-button compact" type="button" data-testid="balance-retry" disabled={balanceLoading} onClick={retryBalance}>
                      {balanceLoading ? "Retrying…" : "Retry balance"}
                    </button>
                  )}
                </div>
              )}
            </section>
          </>
        )}

        {/* CREATION SUCCESS */}
        {page === "create" && !launch && createdToken && (
          <section className="panel">
            <div className="success-banner">
              <span>✓</span>
              <div>
                <strong>Token created on {CLUSTER}</strong>
                <p>Your token and its full supply are confirmed on Solana.</p>
              </div>
            </div>

            <div className="token-preview">
              <div className="token-avatar">
                {createdToken.image ? <img src={createdToken.image} alt="" /> : (createdToken.symbol || "B").slice(0, 1)}
              </div>
              <div className="token-info">
                <strong>
                  {createdToken.name} {createdToken.symbol && `($${createdToken.symbol})`}
                </strong>
                <small>Supply: {Number(createdToken.supply).toLocaleString()}</small>
              </div>
              <span className="preview-tag">{CLUSTER.toUpperCase()}</span>
            </div>

            <div className="launch-review">
              <div className="review-row">
                <span>Mint address</span>
                <a href={explorerAddress(createdToken.mint)} target="_blank" rel="noopener noreferrer">
                  {shorten(createdToken.mint, 6, 6)} ↗
                </a>
              </div>
              <div className="review-row">
                <span>Token account</span>
                <a href={explorerAddress(createdToken.tokenAccount)} target="_blank" rel="noopener noreferrer">
                  {shorten(createdToken.tokenAccount, 6, 6)} ↗
                </a>
              </div>
              <div className="review-row">
                <span>Transaction</span>
                <a href={explorerTx(createdToken.signature)} target="_blank" rel="noopener noreferrer">
                  View ↗
                </a>
              </div>
              <div className="review-row">
                <span>Metadata</span>
                <span>
                  {!createdToken.metadataAttached
                    ? "Not attached"
                    : !createdToken.metadataCheck
                      ? "Not checked"
                      : { verified: "✓ Verified on-chain", onchain_only: "On-chain, file not reachable yet", mismatch: "Doesn't match", missing: "Not found", unsupported: "Unsupported", unavailable: "Couldn't check" }[createdToken.metadataCheck.state]}
                  {createdToken.metadataUri && (
                    <>
                      {" "}
                      <a href={createdToken.metadataUri} target="_blank" rel="noopener noreferrer">
                        View file ↗
                      </a>
                    </>
                  )}
                </span>
              </div>
              {createdToken.metadataCheck?.problems?.length > 0 && <p className="helper">{createdToken.metadataCheck.problems.join(" ")}</p>}
              {!createdToken.metadataUri && (
                <p className="helper">No logo was stored for this token, so wallets will show its name and symbol only.</p>
              )}
            </div>

            <button
              className="secondary-button"
              type="button"
              onClick={() => {
                navigator.clipboard?.writeText(createdToken.mint).then(
                  () => notify("Mint address copied.", "success"),
                  () => notify("Couldn't copy automatically.", "error")
                );
              }}
            >
              Copy mint address
            </button>

            <div className="guided-actions">
              <button className="secondary-button" type="button" onClick={() => navigate("tokens")}>
                Manage token
              </button>
              <button className="primary" type="button" onClick={() => openLiquidity(createdToken.mint)}>
                Create pool <span>→</span>
              </button>
            </div>

            <button className="text-button" type="button" onClick={resetForm}>
              Create another token
            </button>
          </section>
        )}

        {page === "tokens" && (
          <Manage walletTokens={walletTokens} onNavigate={navigate} onUseForLiquidity={openLiquidity} />
        )}

        {page === "liquidity" && (
          <Liquidity walletTokens={walletTokens} initialMint={launch?.mint || liquidityMint} onNavigate={navigate} />
        )}

        {page === "trending" && <Trending onCreateSimilar={createSimilar} />}

        {page === "tools" && <EcosystemTools tool={route.tool} />}

        {page === "help" && (
          <section className="panel">
            <span className="eyebrow">GETTING STARTED</span>
            <h2>Help</h2>
            <p className="muted">How BALNEX works, and answers to common questions.</p>

            <div className="section-heading">How to use</div>
            {GUIDE.map(([title, text], index) => (
              <div className="guide" key={title}>
                <span className="guide-number">{String(index + 1).padStart(2, "0")}</span>
                <div>
                  <strong>{title}</strong>
                  <p>{text}</p>
                </div>
              </div>
            ))}

            <div className="section-heading">FAQ</div>
            <div className="faq-list">
              {FAQS.map((faq, index) => (
                <div className="faq-item" key={faq.question}>
                  <button
                    className="faq-question"
                    type="button"
                    onClick={() => setFaqOpen(faqOpen === index ? null : index)}
                    aria-expanded={faqOpen === index}
                  >
                    {faq.question}
                    <span>{faqOpen === index ? "−" : "+"}</span>
                  </button>
                  {faqOpen === index && <div className="faq-answer">{faq.answer}</div>}
                </div>
              ))}
            </div>

            <div className="notice">
              <span className="notice-icon">ⓘ</span>
              <div>
                <strong>Stay safe</strong>
                <p>Always review transaction details in your wallet. Never share your recovery phrase.</p>
              </div>
            </div>
          </section>
        )}
      </main>

      <footer className="footer">
        <div className="footer-brand" aria-label="BALNEX">
          <span className="brand-b" aria-hidden="true">B</span>
          <span aria-hidden="true">ALNEX</span>
        </div>
        <p>Built for the Solana ecosystem.</p>
        <div className="footer-links">
          <button type="button" onClick={() => navigate("create")}>Create</button>
          <button type="button" onClick={() => navigate("tokens")}>My Tokens</button>
          <button type="button" onClick={() => navigate("liquidity")}>Liquidity</button>
          <button type="button" onClick={() => navigate("tools")}>Tools</button>
          <button type="button" onClick={() => navigate("help")}>Help</button>
        </div>
        <small>© 2026 BALNEX. All rights reserved.</small>
        <small className="build-id" data-testid="build-id" title={BUILD.sha || "Commit unknown"}>
          Build {BUILD.short}
          {BUILD.ref ? ` · ${BUILD.ref}` : ""}
        </small>
      </footer>
    </div>
  );
}
