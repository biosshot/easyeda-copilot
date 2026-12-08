# Replacing a placed component's device

`replace_component_device` swaps the **device** (symbol + footprint) of components
that are already on the schematic, without losing their identity. Use it when a
part must change but the circuit around it does not — a connector substituted for
an equivalent one, a regulator swapped for an alternative package, a part that has
gone end-of-life.

## What it preserves

Position, rotation, mirror, designator, `addIntoBom`, `addIntoPcb` and unique id
are read from the old component and written back to the new one. When the new
symbol shifts a pin by a small amount, the connecting wires are moved to follow
it; a pin that cannot be reconciled gets a short wire patch instead.

It is built on the same `ComponentReplacer` used by circuit assembly, so the same
refusals apply.

## What it refuses

A replacement is rejected, and the old component left untouched, when:

- the new device has a different pin count;
- no pin correspondence can be established by signal name, by pin number or by
  pin name;
- a pin lands outside the accepted coordinate tolerance.

The refusal reason comes back per designator in `results[].cause`. Nothing is
half-applied: a refused component keeps its original device.

## Which reference to pass

Pass `device: { libraryUuid, uuid }` when you already know the exact device. Pass
`partNumber` with an LCSC part number (`C25168873`) or an exact manufacturer part
number when you want the library resolved for you. `partNumber` is rejected when
the library search returns no match or more than one — ambiguity is never
resolved by guessing.

## The PCB is deliberately not touched

A device swap changes the footprint, so the schematic and the PCB are out of step
afterwards. The tool therefore does not pretend to finish the job. Run
`import_pcb_changes` next and confirm the dialog, then check:

- each affected component's pose and layer on the PCB,
- that every pad still carries the expected net,
- native DRC.

Because footprint origins and pin numbering differ between otherwise equivalent
parts, the pad **positions** can match while the pin **numbers** are reversed.
Import restores connectivity by pin number, so a reversed numbering silently
moves the nets onto different contacts. Always compare the pad-to-net mapping
before and after, not just the pad coordinates.

## Example

```
replace_component_device({
  designators: ["RJ1", "RJ2", "RJ3", "RJ5"],
  partNumber: "C25168873",
})
```

A typical refusal reads:

```
RJ1  replaced: false  cause: "Not safe replace pins coord not eq {...} ox .. oy .."
```

which means the new footprint does not register to the same pads — the correct
answer in that situation, and the reason the PCB step must stay manual.
