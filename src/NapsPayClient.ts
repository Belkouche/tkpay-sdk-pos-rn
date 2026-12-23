/**
 * NAPS Pay Client for React Native
 *
 * Main entry point for NAPS Pay terminal integration
 */

import {
  type NapsConfig,
  type PaymentRequest,
  type PaymentResult,
  type SettlementResult,
  type CancellationResult,
  type Receipt,
  type NetworkTestResult,
  type DuplicateReceiptResult,
  type ResetResult,
  type ReferencingResult,
  type TotalsResult,
  type UsbDeviceInfo,
  TLV_TAGS,
  TIDE,
  MESSAGE_TYPES,
  ReceiptType,
  ProtocolVersion,
  NapsError,
  ErrorCode,
} from './types';
import {
  buildPaymentRequest,
  buildConfirmationRequest,
  buildCancellationRequest,
  buildCancellationConfirmation,
  buildDuplicateRequest,
  buildResetRequest,
  buildReferencingRequest,
  buildTotalsRequest,
  buildNetworkTestRequest,
  parseTlv,
  parseReceipt,
  maskCardNumber,
  describeResponseCode,
} from './TlvProtocol';
import { TcpLink, UsbLink, type TerminalLink } from './usb';

// Declare React Native types for build time
declare const require: (module: string) => any;

// Lazy load React Native to avoid build-time dependency
let NapsPayNative: any = null;

function getNativeModule(): any {
  if (NapsPayNative === null) {
    try {
      const { NativeModules, Platform } = require('react-native');

      const LINKING_ERROR =
        `The package 'react-native-tkpay-naps' doesn't seem to be linked. Make sure: \n\n` +
        (Platform.OS === 'ios' ? "- You have run 'pod install'\n" : '') +
        '- You rebuilt the app after installing the package\n' +
        '- You are not using Expo Go (custom native code required)\n';

      NapsPayNative = NativeModules.TkpayNaps
        ? NativeModules.TkpayNaps
        : new Proxy(
            {},
            {
              get() {
                throw new Error(LINKING_ERROR);
              },
            }
          );
    } catch (e) {
      throw new Error('react-native is not available');
    }
  }
  return NapsPayNative;
}

/** The native module, for USB: Android only. */
function getUsbModule(): any {
  const native = getNativeModule();
  if (typeof native.usbListDevices !== 'function') {
    throw new Error('USB is supported on Android only (this platform has no USB serial access to the terminal)');
  }
  return native;
}

/**
 * Default configuration values
 */
const DEFAULT_CONFIG = {
  port: 4444,
  timeout: 120000,
  confirmationTimeout: 40000,
  protocolVersion: ProtocolVersion.V2,
  baudRate: 115200,
};

type ResolvedConfig = NapsConfig & typeof DEFAULT_CONFIG;

/**
 * NAPS Pay Client
 */
export class NapsPayClient {
  private config: ResolvedConfig;
  private sequenceCounter: number = 1;
  private readonly link: TerminalLink;

  constructor(config: NapsConfig) {
    const minTimeout = 1000; // 1 second
    let timeout = config.timeout ?? DEFAULT_CONFIG.timeout;
    let confirmationTimeout =
      config.confirmationTimeout ?? DEFAULT_CONFIG.confirmationTimeout;

    if (timeout < minTimeout) {
      console.warn(
        `[TKPAY] Warning: NapsConfig.timeout (${timeout}ms) is too low. Using minimum value: ${minTimeout}ms`
      );
      timeout = minTimeout;
    }
    if (confirmationTimeout < minTimeout) {
      console.warn(
        `[TKPAY] Warning: NapsConfig.confirmationTimeout (${confirmationTimeout}ms) is too low. Using minimum value: ${minTimeout}ms`
      );
      confirmationTimeout = minTimeout;
    }

    this.config = {
      ...DEFAULT_CONFIG,
      ...config,
      timeout,
      confirmationTimeout,
    };

    if (config.transport === 'usb') {
      this.link = new UsbLink(getUsbModule, {
        terminal: config.usbDevice ?? 'auto',
        deviceName: config.usbDeviceName,
        baudRate: this.config.baudRate,
        terminator: this.config.protocolVersion === ProtocolVersion.V1 ? '?' : '!',
      });
    } else {
      if (!config.host) throw new Error("NapsConfig.host is required with transport 'tcp'");
      this.link = new TcpLink(getNativeModule, config.host, this.config.port);
    }
  }

  /**
   * USB devices Android sees (Android only), to pick `usbDeviceName` by hand. Lists, opens nothing.
   */
  static async listUsbDevices(): Promise<UsbDeviceInfo[]> {
    return getUsbModule().usbListDevices();
  }

  /**
   * USB: the terminal on the cable, identified from the USB devices (opens nothing, sends
   * nothing). TCP: undefined.
   */
  async usbTerminal(): Promise<'ingenico' | 'sunmi' | undefined> {
    return this.link instanceof UsbLink ? this.link.resolve() : undefined;
  }

  /** Close the USB port (TCP: nothing to do). Call it when the till closes, not between sales. */
  disconnect(): void {
    this.link.close();
  }

  /**
   * Process a payment transaction
   *
   * This performs the complete two-phase payment flow:
   * 1. Send payment request → Customer taps card
   * 2. Send confirmation → Transaction complete
   */
  async processPayment(request: PaymentRequest): Promise<PaymentResult> {
    // Validate request
    this.validateRequest(request);

    const ncai = request.registerId + request.cashierId;
    const sequence = request.sequence || this.generateSequence();

    try {
      // Build payment request TLV
      const paymentTlv = buildPaymentRequest(request.amount, ncai, sequence);

      // Phase 1: Send payment request
      const paymentResponse = await this.link.request(paymentTlv, this.config.timeout);

      const paymentFields = parseTlv(paymentResponse);

      // Check response code
      const responseCode = paymentFields[TLV_TAGS.CR];
      if (!responseCode) {
        throw NapsError.invalidResponse('Missing response code');
      }

      if (responseCode !== '000') {
        return this.buildFailedResult(responseCode, paymentFields);
      }

      // Approved but no STAN: no confirmation can be sent, so the terminal reverses the sale.
      const stan = paymentFields[TLV_TAGS.STAN];
      if (!stan) {
        return this.unconfirmedResult(paymentFields, 'INVALID_RESPONSE', 'Approved without a STAN: not confirmed');
      }

      // Build confirmation TLV (v2 §4.2): echo MT/DE + NCAR + DAEX from the
      // approved Payment Response so the terminal can reinforce coherence checks.
      const confirmTlv = buildConfirmationRequest(stan, ncai, sequence, {
        amountCentimes: Math.round(request.amount * 100),
        ncar: paymentFields[TLV_TAGS.NCAR],
        daex: paymentFields[TLV_TAGS.DAEX],
      });

      // Phase 2: Send confirmation (on same connection)
      let confirmResponse: string;
      try {
        confirmResponse = await this.link.confirm(confirmTlv, this.config.confirmationTimeout);
      } catch (error: unknown) {
        // No usable TM 102 (timeout or connection lost): the outcome is unknown. Reported as declined, never as an approval,
        // with the STAN, masked card and merchant copy kept so the terminal's last ticket can
        // be checked. The terminal normally reverses the sale itself.
        const detail = error instanceof Error ? error.message : String(error);
        return this.unconfirmedResult(
          paymentFields,
          'TIMEOUT',
          `Confirmation not received (${detail}): result unknown, check the terminal's last ticket`
        );
      }

      const confirmFields = parseTlv(confirmResponse);

      // The terminal can refuse the confirmation (TM=102): 302 = sale not found,
      // 482 = already cancelled (the terminal auto-reverses). Not an approval.
      const confirmCode = confirmFields[TLV_TAGS.CR];
      if (confirmCode !== undefined && confirmCode !== '000') {
        return this.buildFailedResult(confirmCode, confirmFields);
      }

      // Build successful result — merchant copy from Phase 1, customer copy from Phase 2
      return this.buildSuccessResult(paymentFields, confirmFields);
    } catch (error: unknown) {
      if (error instanceof NapsError) {
        throw error;
      }

      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';

      // Native reader rejected the reply (over 64 KB)
      if ((error as { code?: string } | null)?.code === 'INVALID_RESPONSE') {
        throw NapsError.invalidResponse(errorMessage);
      }
      if (errorMessage.includes('timeout')) {
        throw NapsError.timeout();
      }
      if (
        errorMessage.includes('connect') ||
        errorMessage.includes('connection')
      ) {
        throw NapsError.connectionFailed(errorMessage);
      }

      throw new NapsError(ErrorCode.UNKNOWN_ERROR, errorMessage);
    }
  }

  /**
   * Telecollecte is not part of the NapsPay ECR protocol.
   *
   * Sends nothing and returns `success: false` with `responseCode: 'UNSUPPORTED'`.
   * Spec v2.0 §4.7 defines TM=010 as Payment Totals: the terminal prints the daily
   * totals ticket and closes no batch. Run the telecollecte from the terminal menu.
   * Use totals() for the daily totals ticket.
   *
   * @deprecated Telecollecte cannot be triggered over the ECR protocol. Use totals().
   * @param registerId Register ID (2 digits)
   * @param cashierId Cashier ID (5 digits)
   */
  async settlement(_registerId: string, _cashierId: string): Promise<SettlementResult> {
    return {
      success: false,
      responseCode: 'UNSUPPORTED',
      error:
        'Telecollecte is not part of the NapsPay ECR protocol: run it from the terminal menu. Use totals() for the daily totals ticket.',
    };
  }

  /**
   * Test connection to terminal (TCP-level only)
   */
  async testConnection(): Promise<boolean> {
    try {
      // USB: true when the terminal is found among the USB devices (nothing is sent)
      if (this.link instanceof UsbLink) return (await this.link.resolve()) !== undefined;
      return await getNativeModule().testConnection(
        this.config.host,
        this.config.port,
        5000
      );
    } catch {
      return false;
    }
  }

  /**
   * Network test (TM=009) — Ingenico over USB only.
   *
   * Over TCP, or to a Sunmi over USB, it sends nothing and returns `success: false` with
   * `responseCode: 'UNSUPPORTED'`: the NapsPay app on Sunmi terminals does not implement
   * TM=009 (it answers TM=101 with CR=902), and a test frame crashed the app on a Sunmi P2.
   * Use testConnection() to check that the terminal is reachable.
   *
   * @param registerId Register ID (2 digits)
   * @param cashierId  Cashier ID (5 digits)
   */
  async networkTest(
    registerId: string,
    cashierId: string
  ): Promise<NetworkTestResult> {
    try {
      if (!(this.link instanceof UsbLink) || (await this.link.resolve()) !== 'ingenico') {
        return {
          success: false,
          responseCode: 'UNSUPPORTED',
          error:
            "Network test not supported over TCP or to a Sunmi (the terminal's payment app does not implement TM 009)",
        };
      }
      const started = Date.now();
      const raw = await this.link.request(
        buildNetworkTestRequest(registerId + cashierId, this.generateSequence()),
        this.config.timeout
      );
      const responseCode = parseTlv(raw)[TLV_TAGS.CR] ?? '';
      return {
        success: responseCode === '000',
        responseCode,
        rttMs: Date.now() - started,
        error: responseCode === '000' ? undefined : `Network test failed with code: ${responseCode}`,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, responseCode: '', error: message };
    }
  }

  /**
   * Cancel (void) a previous transaction — two-phase flow (TM=003 → TM=004)
   *
   * NapsPay v5.4.4+ requires [amountCentimes] (TAG 002) in the TM=003 frame.
   * Flow on a single TCP connection:
   *   1. Send TM=003 → terminal replies MT=103 (CR=000 = transaction found)
   *   2. Send TM=004 → terminal executes the reversal and replies MT=104
   *      (CR=480 or 000 = cancellation completed, spec §4.4)
   *
   * A missing MT=104 reply (timeout) or MT=104 CR=995 is NOT treated as success:
   * the result is `success: false` with `pendingConfirmation: true` — verify the
   * void by STAN (printDuplicate, TM=008) before treating the transaction as voided.
   *
   * @param stan       STAN of the transaction to cancel
   * @param registerId Register ID (2 digits)
   * @param cashierId  Cashier ID (5 digits)
   * @param sequence   Sequence number of the original transaction, sent as NSA (TAG 005);
   *                   the void itself gets a new sequence (NS), repeated in TM=004
   * @param amountCentimes  Original amount in centimes (required for v5.4.4+)
   */
  async cancelPayment(
    stan: string,
    registerId: string,
    cashierId: string,
    sequence: string,
    amountCentimes?: number
  ): Promise<CancellationResult> {
    const ncai = registerId + cashierId;
    const voidSequence = this.generateSequence();
    const tlv = buildCancellationRequest(stan, ncai, voidSequence, amountCentimes, sequence);

    try {
      // Phase 1: send TM=003, keep connection open — terminal replies MT=103 immediately
      const raw1 = await this.link.request(tlv, this.config.timeout);

      const fields1 = parseTlv(raw1);
      const mt1 = fields1[TLV_TAGS.TM] ?? '';
      const cr1 = fields1[TLV_TAGS.CR] ?? '';
      const dp1 = fields1[TLV_TAGS.DP];
      const merchantReceipt = dp1 ? parseReceipt(dp1, ReceiptType.MERCHANT) : undefined;

      // MT=104 direct means already finalised (shouldn't normally happen)
      if (mt1 === MESSAGE_TYPES.CANCELLATION_CONFIRMATION_RESPONSE) {
        return this.buildVoidResult(fields1, fields1[TLV_TAGS.STAN], undefined);
      }

      if (mt1 !== MESSAGE_TYPES.CANCELLATION_RESPONSE || cr1 !== '000') {
        return {
          success: false,
          responseCode: cr1,
          stan: fields1[TLV_TAGS.STAN],
          error: `Cancellation failed with code: ${cr1}`,
        };
      }

      // Phase 2: send TM=004 confirmation on the same connection → MT=104.
      // NS (TAG 004) carries the same sequence as the TM=003 (spec §4.4: 004.NS = 003.NS).
      // Echo MT/DE and DATR/HETR from the MT=103 response — MT is required by v5.4.4+.
      const confirmTlv = buildCancellationConfirmation(
        fields1[TLV_TAGS.STAN] ?? stan,
        ncai,
        voidSequence,
        {
          amount: fields1[TLV_TAGS.MT],
          currency: fields1[TLV_TAGS.DE],
          datr: fields1[TLV_TAGS.DATR],
          hetr: fields1[TLV_TAGS.HETR],
        }
      );
      let raw2: string;
      try {
        raw2 = await this.link.confirm(confirmTlv, this.config.confirmationTimeout);
      } catch (error: unknown) {
        // MT=103 only means the transaction was found; TM=004 executes the reversal
        // (spec §4.3/§4.4). No MT=104 → outcome unknown: fail closed, flag for verification.
        const message = error instanceof Error ? error.message : '';
        if (!/time(d)?\s?out/i.test(message)) throw error;
        return {
          success: false,
          responseCode: cr1,
          stan: fields1[TLV_TAGS.STAN],
          merchantReceipt,
          pendingConfirmation: true,
          error: 'No MT=104 cancellation confirmation received — verify by STAN',
        };
      }

      return this.buildVoidResult(parseTlv(raw2), fields1[TLV_TAGS.STAN], merchantReceipt);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, responseCode: '', error: message };
    }
  }

  /**
   * Request a duplicate receipt from the terminal (TM=008)
   *
   * Reprints the last transaction receipt. Pass stan to reprint a specific
   * transaction; omit to reprint the last one.
   *
   * @param registerId Register ID (2 digits)
   * @param cashierId  Cashier ID (5 digits)
   * @param stan       Optional STAN of the transaction to reprint
   */
  async printDuplicate(
    registerId: string,
    cashierId: string,
    stan?: string
  ): Promise<DuplicateReceiptResult> {
    const ncai = registerId + cashierId;
    const tlv = buildDuplicateRequest(ncai, stan, this.generateSequence());

    try {
      const raw = await this.link.request(tlv, this.config.timeout);

      const fields = parseTlv(raw);
      const responseCode = fields[TLV_TAGS.CR] ?? '';
      const dpValue = fields[TLV_TAGS.DP];
      const merchantReceipt = dpValue
        ? parseReceipt(dpValue, ReceiptType.MERCHANT)
        : undefined;

      return {
        success: responseCode === '000',
        responseCode,
        merchantReceipt,
        error: responseCode !== '000'
          ? `Duplicate receipt failed with code: ${responseCode}`
          : undefined,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, responseCode: '', error: message };
    }
  }

  /**
   * Reset the terminal PinPAD (TM=012)
   *
   * Sends the terminal back to idle ("Attente Caisse") state.
   * Use if the terminal is stuck in card-waiting mode.
   *
   * @param registerId Register ID (2 digits)
   * @param cashierId  Cashier ID (5 digits)
   */
  async resetPinPad(
    registerId: string,
    cashierId: string
  ): Promise<ResetResult> {
    const ncai = registerId + cashierId;
    const tlv = buildResetRequest(ncai, this.generateSequence());

    try {
      const raw = await this.link.request(tlv, this.config.timeout);

      const fields = parseTlv(raw);
      const responseCode = fields[TLV_TAGS.CR] ?? '';

      return {
        success: responseCode === '000',
        responseCode,
        error: responseCode !== '000'
          ? `Reset failed with code: ${responseCode}`
          : undefined,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, responseCode: '', error: message };
    }
  }

  /**
   * Run terminal referencing / configuration sync (TM=013)
   *
   * Must be called at least once before the first payment to download
   * merchant config from the NAPS server. Also useful for troubleshooting
   * terminal configuration issues.
   *
   * @param registerId Register ID (2 digits)
   * @param cashierId  Cashier ID (5 digits)
   * @param tide       Parameter set (TAG 020): TIDE.MERCHANT "01" (default) or TIDE.RECHARGE "02"
   */
  async referencing(
    registerId: string,
    cashierId: string,
    tide: string = TIDE.MERCHANT
  ): Promise<ReferencingResult> {
    const ncai = registerId + cashierId;
    const tlv = buildReferencingRequest(ncai, this.generateSequence(), tide);

    try {
      const raw = await this.link.request(tlv, this.config.timeout);

      const fields = parseTlv(raw);
      const responseCode = fields[TLV_TAGS.CR] ?? '';
      const dpValue = fields[TLV_TAGS.DP];
      const receipt = dpValue
        ? parseReceipt(dpValue, ReceiptType.MERCHANT)
        : undefined;

      return {
        success: responseCode === '000',
        responseCode,
        parameterSet: fields[TLV_TAGS.TIDE] ?? tide,
        receipt,
        error: responseCode !== '000'
          ? `Referencing failed with code: ${responseCode}`
          : undefined,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, responseCode: '', error: message };
    }
  }

  /**
   * Request the terminal's running batch totals (TM=010)
   *
   * Shares the TM with settlement() but carries a sequence number (NS)
   * and returns the totals receipt.
   *
   * @param registerId Register ID (2 digits)
   * @param cashierId  Cashier ID (5 digits)
   */
  async totals(
    registerId: string,
    cashierId: string
  ): Promise<TotalsResult> {
    const ncai = registerId + cashierId;
    const tlv = buildTotalsRequest(ncai, this.generateSequence());

    try {
      const raw = await this.link.request(tlv, this.config.timeout);

      const fields = parseTlv(raw);
      const responseCode = fields[TLV_TAGS.CR] ?? '';
      const dpValue = fields[TLV_TAGS.DP];
      const receipt = dpValue
        ? parseReceipt(dpValue, ReceiptType.MERCHANT)
        : undefined;

      return {
        success: responseCode === '000',
        responseCode,
        receipt,
        error: responseCode !== '000'
          ? `Totals failed with code: ${responseCode}`
          : undefined,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      return { success: false, responseCode: '', error: message };
    }
  }

  /**
   * Validate payment request
   */
  private validateRequest(request: PaymentRequest): void {
    if (request.amount <= 0) {
      throw new NapsError(ErrorCode.INVALID_RESPONSE, 'Amount must be positive');
    }
    if (request.registerId.length !== 2) {
      throw new NapsError(
        ErrorCode.INVALID_RESPONSE,
        'Register ID must be 2 digits'
      );
    }
    if (request.cashierId.length !== 5) {
      throw new NapsError(
        ErrorCode.INVALID_RESPONSE,
        'Cashier ID must be 5 digits'
      );
    }
  }

  /**
   * Generate sequence number (6 digits)
   */
  private generateSequence(): string {
    const seq = this.sequenceCounter++;
    if (this.sequenceCounter > 999999) {
      this.sequenceCounter = 1;
    }
    return seq.toString().padStart(6, '0');
  }

  /**
   * Build successful payment result
   */
  private buildSuccessResult(
    paymentFields: Record<string, string>,
    fields: Record<string, string>
  ): PaymentResult {
    // Receipts as sent: Phase-1 DP is the merchant copy, Phase-2 DP the customer copy
    const merchantDp = paymentFields[TLV_TAGS.DP];
    const customerDp = fields[TLV_TAGS.DP];
    const merchantReceipt = merchantDp
      ? parseReceipt(merchantDp, ReceiptType.MERCHANT)
      : undefined;
    const customerReceipt = customerDp
      ? parseReceipt(customerDp, ReceiptType.CUSTOMER)
      : undefined;

    const stan = fields[TLV_TAGS.STAN] || '';
    const ncai = fields[TLV_TAGS.NCAI] || '';
    const sequence = fields[TLV_TAGS.NS] || '';

    return {
      success: true,
      responseCode: fields[TLV_TAGS.CR] || '000',
      stan,
      maskedCardNumber: fields[TLV_TAGS.NCAR],
      cardExpiry: fields[TLV_TAGS.DAEX],
      cardholderName: fields[TLV_TAGS.NPRT],
      entryMode: fields[TLV_TAGS.EM],
      authNumber: fields[TLV_TAGS.NA],
      ncai,
      sequence,
      transactionDate: fields[TLV_TAGS.DATR],
      transactionTime: fields[TLV_TAGS.HETR],
      merchantReceipt,
      customerReceipt,
    };
  }

  /**
   * Build cancellation result from the MT=104 reply (spec §4.4).
   * Receipts: MT=103 DP = merchant copy, MT=104 DP = customer copy; when MT=103 has
   * no DP, the MT=104 DP is the merchant copy and there is no customer copy.
   * Response codes:
   * CR=480 or 000 = completed; CR=995 = unconfirmed (seen with successful voids
   * on the live terminal) → pending, verify by STAN; anything else = failed.
   */
  private buildVoidResult(
    fields: Record<string, string>,
    fallbackStan: string | undefined,
    merchantReceipt: Receipt | undefined
  ): CancellationResult {
    const cr = fields[TLV_TAGS.CR] ?? '';
    const dp = fields[TLV_TAGS.DP];
    const success = cr === '000' || cr === '480';
    const pending = cr === '995';

    // No receipt with MT=103 (Ingenico Lane3600, Sunmi P2): the MT=104 receipt is the
    // merchant copy ("Copie Commerçant") and there is no customer copy.
    const merchant = merchantReceipt ?? (dp ? parseReceipt(dp, ReceiptType.MERCHANT) : undefined);
    const customer = merchantReceipt && dp ? parseReceipt(dp, ReceiptType.CUSTOMER) : undefined;

    return {
      success,
      responseCode: cr,
      stan: fields[TLV_TAGS.STAN] ?? fallbackStan,
      merchantReceipt: merchant,
      customerReceipt: customer,
      pendingConfirmation: pending || undefined,
      error: success
        ? undefined
        : pending
          ? `Cancellation unconfirmed (code: ${cr}) — verify by STAN`
          : `Cancellation failed with code: ${cr}`,
    };
  }

  /**
   * An authorised payment (TM 101 CR 000) that was not confirmed: declined, with what TM 101
   * carried (STAN, masked card, merchant copy) so the terminal's last ticket can be checked.
   */
  private unconfirmedResult(
    paymentFields: Record<string, string>,
    responseCode: string,
    error: string
  ): PaymentResult {
    const approved = this.buildSuccessResult(paymentFields, paymentFields);
    return { ...approved, success: false, responseCode, customerReceipt: undefined, error };
  }

  /**
   * Build failed payment result
   */
  private buildFailedResult(
    responseCode: string,
    fields: Record<string, string>
  ): PaymentResult {
    let errorMessage: string;
    switch (responseCode) {
      case '909':
        errorMessage = 'Terminal or server is down';
        break;
      case '302':
        errorMessage = 'Transaction not found';
        break;
      case '482':
        errorMessage = 'Transaction already cancelled';
        break;
      case '480':
        errorMessage = 'Transaction cancelled';
        break;
      default:
        errorMessage = `${describeResponseCode(responseCode)} (code: ${responseCode})`;
    }

    const dpValue = fields[TLV_TAGS.DP];

    return {
      success: false,
      responseCode,
      stan: fields[TLV_TAGS.STAN],
      maskedCardNumber: fields[TLV_TAGS.NCAR],
      merchantReceipt: dpValue
        ? parseReceipt(dpValue, ReceiptType.MERCHANT)
        : undefined,
      error: errorMessage,
    };
  }
}

/**
 * Utility function to mask card numbers
 */
export { maskCardNumber };
