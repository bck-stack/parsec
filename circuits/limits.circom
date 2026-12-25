pragma circom 2.2.0;

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/bitify.circom";
include "circomlib/circuits/mux1.circom";

// "My owner lets me pay this recipient, at least this much at a time and at
// least this much a day."
//
// The ledger holds one number for everything an agent may do:
//
//   root = Poseidon(list, perPaymentMax + perDayMax * 2^64, salt)
//
// where `list` is the root of a Merkle tree over the recipients. The proof
// opens one recipient and shows two amounts that are not above the real limits.
// The other recipients, how many there are, and the real limits stay hidden:
// the salt is a random number of 248 bits, so nobody finds them by trying.
template Limits(DEPTH) {
    signal input root;
    // The first byte of SHA-256 of the recipient's XDR is set to 0, so it fits
    // the field. The contract computes it from the address itself.
    signal input recipient;
    // In dollars with 7 decimals. The contract passes numbers below 2^64.
    signal input perPayment;
    signal input perDay;

    signal input perPaymentMax;
    signal input perDayMax;
    signal input salt;
    signal input siblings[DEPTH];
    signal input right[DEPTH];

    // Without these two, another pair of limits would give the same sum below.
    component paymentBits = Num2Bits(64);
    paymentBits.in <== perPaymentMax;
    component dayBits = Num2Bits(64);
    dayBits.in <== perDayMax;

    // A difference below zero is a number of 254 bits here.
    component underPayment = Num2Bits(64);
    underPayment.in <== perPaymentMax - perPayment;
    component underDay = Num2Bits(64);
    underDay.in <== perDayMax - perDay;

    signal node[DEPTH + 1];
    node[0] <== recipient;
    component side[DEPTH];
    component hash[DEPTH];
    for (var i = 0; i < DEPTH; i++) {
        right[i] * (right[i] - 1) === 0;
        side[i] = MultiMux1(2);
        side[i].c[0][0] <== node[i];
        side[i].c[0][1] <== siblings[i];
        side[i].c[1][0] <== siblings[i];
        side[i].c[1][1] <== node[i];
        side[i].s <== right[i];
        hash[i] = Poseidon(2);
        hash[i].inputs[0] <== side[i].out[0];
        hash[i].inputs[1] <== side[i].out[1];
        node[i + 1] <== hash[i].out;
    }

    component whole = Poseidon(3);
    whole.inputs[0] <== node[DEPTH];
    whole.inputs[1] <== perPaymentMax + perDayMax * (1 << 64);
    whole.inputs[2] <== salt;
    root === whole.out;
}

component main {public [root, recipient, perPayment, perDay]} = Limits(8);
