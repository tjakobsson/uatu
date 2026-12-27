// Takes a control out of the page while the agent lacks its capability, and
// puts it back where it was.

// An absent capability presents no control — absent from the DOM, as the
// capability rule and its tests mean it — but capabilities change with the
// selected conversation's agent now, so removal must be reversible: a
// stable anchor remembers the spot and the control returns through it.
export function createCapabilityControl(element: HTMLElement | null, unhide = true): (present: boolean) => void {
  if (!element || !element.parentNode) return (_present: boolean) => {};
  const anchor = element.ownerDocument.createComment("capability-slot");
  element.parentNode.insertBefore(anchor, element);
  return (present: boolean) => {
    if (present) {
      if (!element.isConnected) anchor.parentNode?.insertBefore(element, anchor.nextSibling);
      // Markup may ship the control hidden until an agent declares it;
      // a control whose own renderer governs hidden opts out.
      if (unhide) element.hidden = false;
    } else if (element.isConnected) element.remove();
  };
}
