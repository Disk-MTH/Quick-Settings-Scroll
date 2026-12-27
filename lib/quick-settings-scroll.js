// SPDX-FileCopyrightText: 2026 Disk_MTH
// SPDX-License-Identifier: GPL-2.0-or-later

// A Quick Settings menu taller than the screen runs off the bottom edge and
// there is no way to reach what is down there. Three things in GNOME Shell
// 49-51 add up to that:
//
//  1. PanelMenu.Button._onOpenStateChanged does set a max-height on
//     `menu.actor` on every open. But QuickSettingsMenu replaces `actor` with
//     a 0x0 St.Widget that exists only to host the submenu overlay, so that
//     ceiling lands on an actor which constrains nothing.
//  2. There is no scroll view at the top level. PopupSubMenu has one, which
//     is why submenus scroll and the menu holding them does not; PopupMenu
//     itself only does `_boxPointer.bin.set_child(this.box)`.
//  3. The submenus are not inside the popup at all. `_overlay` is a sibling
//     of `_boxPointer` under that 0x0 widget, held over the right row by
//     constraints, and nothing clips it. Scroll the grid and an open submenu
//     travels with its toggle straight out of the menu, over the panel and
//     the desktop.
//
// So: a scroll view around the grid, a ceiling in a place that actually bites,
// and a non-reactive mirror scroll view around the overlay kept outside
// `_boxPointer`. No shell method is replaced. `addItem`, `insertItemBefore`,
// `getFirstItem`, `open` and `close` go on driving the same `_grid` and
// `_overlay` objects, so other extensions adding toggles see no difference.
//
//   before                             after
//   ------                             -----
//   actor        St.Widget 0x0         actor
//   +- _boxPointer                     +- _boxPointer   <- max-height here
//   |  +- bin                          |  +- bin
//   |     +- box  .quick-settings      |     +- box
//   |        +- _grid                  |        +- scrollView
//   +- _overlay   (submenus)           |           +- viewport
//                                      |              +- _grid
//                                      +- overlayView   (non-reactive mirror)
//                                         +- viewport
//                                            +- spacer
//                                            +- _overlay (submenus)
//
// The overlay stays outside `_boxPointer`, and that is the point: the shell
// dims the box pointer while a submenu is up, so anything inside it recedes
// and the overlay, being outside, keeps its colours. Wrapping `_overlay` in
// its own non-reactive `St.ScrollView` driven by the same adjustment lets open
// submenu cards share the exact same `-st-vfade-offset` edge fade as the grid
// while clicks and touch drags pass straight through to the toggles beneath.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Slider } from 'resource:///org/gnome/shell/ui/slider.js';

// Logical pixels left between the popup and the edge of the work area, so a
// clamped menu keeps clear breathing room from the screen edge.
const EDGE_MARGIN = 24;

// Subpixel tolerance (in stage pixels) when deciding whether the scroll view
// still has room to move in a given direction. Avoids floating-point noise
// preventing parent gestures (such as TouchUp's swipe-to-close) from taking
// over when the menu fits or has reached its top or bottom boundary.
const SCROLL_EPSILON = 1;

// Blur my Shell's documented way of leaving a popup surface unblurred. It does
// nothing when that extension isn't there.
const BLUR_SKIP_CLASS = 'bms-popup-blur-skip';

// St.Viewport takes its scroll range from the layout's *minimum* height, but
// the grid lays its rows and the open submenu out at their natural one. The two
// differ as soon as a submenu holds a scrollable list, whose minimum is next to
// nothing, and the range then ends that much short of the content. Reporting
// the natural height as the minimum makes the range cover what is drawn.
const NaturalHeightLayout = GObject.registerClass(
class NaturalHeightLayout extends Clutter.BinLayout {
    vfunc_get_preferred_height(container, forWidth) {
        const [, natHeight] = super.vfunc_get_preferred_height(container, forWidth);
        return [natHeight, natHeight];
    }
});

export class QuickSettingsScroll {
    constructor() {
        this._menu = null;
        this._scrollView = null;
        this._stack = null;
        this._overlayView = null;
        this._overlayStack = null;
        this._overlaySpacer = null;
        this._heightBinding = null;
        this._themeContext = null;
        this._panGesture = null;
        this._submenuPanGestures = new Map();
        // Everything revert() needs to put the shell back exactly as it was.
        this._gridIndex = -1;
        this._overlayIndex = -1;
        this._overlayConstraints = null;
        this._overlayLayout = null;
        this._boxPointerStyle = null;
        this._lastMaxHeight = null;
        this._boxStyle = null;
        this._gridStyle = null;
        this._overlayTranslationY = 0;
        this._overlayY = null;
        this._overlayYLaterId = 0;
    }

    /* ------------------------------- apply ------------------------------ */

    apply() {
        if (this._scrollView)
            return;

        const menu = Main.panel.statusArea.quickSettings?.menu;
        // A shell whose Quick Settings no longer looks like the tree above.
        // Nothing is touched: a half-built patch would be worse than a menu
        // that still cannot scroll.
        if (!menu?.box || !menu._grid || !menu._overlay || !menu._boxPointer) {
            console.warn('quick-settings-scroll: Quick Settings does not look ' +
                'like the tree this patches; leaving it alone');
            return;
        }

        const { box, _grid: grid, _overlay: overlay } = menu;

        // Recorded before anything moves, so revert() has what it needs even
        // if the surgery below gives up half way.
        this._menu = menu;
        this._boxPointerStyle = menu._boxPointer.style;
        this._boxStyle = box.style;
        this._gridStyle = grid.style;
        this._overlayTranslationY = overlay.translation_y;
        this._themeContext = St.ThemeContext.get_for_stage(global.stage);
        // Positions, not just parents: another extension may already have put
        // a row of its own in `box`, and putting the grid back on the end of
        // it would silently reorder that extension's menu.
        this._gridIndex = box.get_children().indexOf(grid);
        this._overlayIndex = menu.actor.get_children().indexOf(overlay);

        this._scrollView = new St.ScrollView({
            style_class: 'qs-scroll-view',
            hscrollbar_policy: St.PolicyType.NEVER,
            // EXTERNAL rather than NEVER, and it is not a detail: NEVER makes
            // the view's own minimum height that of its child, which is the
            // very thing the max-height below has to be free to override.
            // EXTERNAL reports a minimum of zero and draws no scrollbar,
            // which is exactly the pair we want -- a bar inside a popup this
            // narrow would have to eat into the grid or overlap a toggle.
            // Neither policy stops the wheel: st_scroll_view_scroll_event
            // never reads it. The fade at the top and bottom edges, from
            // stylesheet.css, is what says there is more menu past them.
            vscrollbar_policy: St.PolicyType.EXTERNAL,
            x_expand: true,
            y_expand: true,
        });

        box.remove_child(grid);

        // St.Viewport and not a plain St.Widget: a ScrollView only takes a
        // child implementing StScrollable, and Viewport is the one that does
        // it. It scrolls by transform rather than by reallocation, and that is
        // what lets the overlay stay outside and still keep up: its submenus'
        // BindConstraints resolve the toggle's position *in overlay
        // coordinates*, and the toggle is inside the viewport, so the scroll
        // is already in that figure. What the constraints do not do on their
        // own is re-run, a transform repainting without relayout, which is
        // what _followScroll() below asks for.
        //
        // A layout that honours the grid's margins, for _syncPadding(), and
        // makes all of its natural height reachable.
        this._stack = new St.Viewport({
            layout_manager: new NaturalHeightLayout(),
            x_expand: true,
        });
        this._stack.add_child(grid);
        this._scrollView.child = this._stack;
        box.insert_child_at_index(this._scrollView, this._gridIndex);

        // A second, non-reactive scroll view for _overlay alone, kept as a
        // sibling of _boxPointer so the shell's dim effect still leaves open
        // submenus undimmed. Using a ScrollView gives open submenu cards the
        // exact same -st-vfade-offset edge fade, clipping, and scroll tracking
        // as the grid behind them (StScrollViewFade requires an St.ScrollView).
        // Keeping the view, viewport, and spacer non-reactive -- and disabling
        // mouse/touch scrolling on this mirror view -- ensures clicks, sliders,
        // and TouchUp swipes pass straight through to the toggles underneath
        // whenever no submenu covers that spot.
        this._overlayView = new St.ScrollView({
            style_class: 'qs-scroll-view',
            reactive: false,
            enable_mouse_scrolling: false,
            hscrollbar_policy: St.PolicyType.EXTERNAL,
            vscrollbar_policy: St.PolicyType.EXTERNAL,
        });
        if (typeof this._overlayView.set_touch_scrolling === 'function')
            this._overlayView.set_touch_scrolling(false);

        // Move the shell's own overlay constraints by identity onto the mirror
        // view so QuickSettingsMenu's updateOffset() closures continue driving
        // its origin and width, then bind its height to the grid's scroll view.
        this._overlayConstraints = overlay.get_constraints();
        for (const constraint of this._overlayConstraints) {
            overlay.remove_constraint(constraint);
            this._overlayView.add_constraint(constraint);
        }

        // The shell's Y constraint follows the grid, which now starts a margin
        // below the top of its scroll view (see _syncPadding). This one runs
        // after it and lines the mirror up with the view instead.
        this._overlayY = new Clutter.BindConstraint({
            coordinate: Clutter.BindCoordinate.Y,
            source: menu._boxPointer,
        });
        this._overlayView.add_constraint(this._overlayY);
        this._scrollView.connectObject(
            'notify::allocation', () => this._syncOverlayY(), this);
        box.connectObject('notify::y', () => this._syncOverlayY(), this);
        menu._boxPointer.bin.connectObject(
            'notify::y', () => this._syncOverlayY(), this);
        this._overlayView.add_constraint(new Clutter.BindConstraint({
            coordinate: Clutter.BindCoordinate.HEIGHT,
            source: this._scrollView,
        }));

        this._overlayStack = new St.Viewport({
            layout_manager: new Clutter.BinLayout(),
            reactive: false,
            x_expand: true,
        });
        // St.Viewport derives its adjustment upper bound from its children's
        // preferred height, so a non-reactive spacer bound to the grid view's
        // upper gives this mirror view the exact same scroll range.
        this._overlaySpacer = new Clutter.Actor({ reactive: false });
        this._overlayStack.add_child(this._overlaySpacer);

        this._overlayLayout = {
            x_expand: overlay.x_expand,
            y_expand: overlay.y_expand,
            x_align: overlay.x_align,
            y_align: overlay.y_align,
        };
        overlay.set({
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.START,
        });

        menu.actor.remove_child(overlay);
        this._overlayStack.add_child(overlay);
        this._overlayView.child = this._overlayStack;
        menu.actor.add_child(this._overlayView);

        this._syncPadding();
        this._setupTouchScrolling();
        this._watchSubmenus(overlay);
        this._followScroll();

        // What actually turns the wheel, and the reason a scroll view alone
        // is not enough.
        //
        // A wheel over a quick toggle never reaches the view above it. The
        // toggles are St.Buttons, and an St.Button carries a
        // ClutterClickGesture as an actor action; actions run in the capture
        // phase, ahead of every signal, and the event is gone before an
        // ancestor is asked. Measured in a nested shell with the pointer on a
        // toggle: not one actor on the chain from that toggle up to the stage
        // sees the event, in either phase, and the menu does not move. The
        // frame around the grid and the gaps between toggles do scroll, which
        // is what makes the fault look intermittent rather than total.
        //
        // So this listens in the capture phase, on the way down, before any
        // of that can happen, and on the box pointer because it is an
        // ancestor of everything in the popup. What genuinely wants a wheel
        // of its own still gets it: _onCapturedEvent steps back for sliders
        // and for the scroll views inside a submenu's list.
        menu._boxPointer.connectObject(
            'captured-event', (_a, event) => this._onCapturedEvent(event),
            // Recompute on visibility change too: touch gesture extensions
            // (e.g. TouchUp) suppress open-state-changed while swiping the
            // menu open and read get_preferred_height() right after show().
            'notify::visible', () => {
                if (menu._boxPointer.visible)
                    this._clamp();
            },
            'arrow-side-changed', () => this._clamp(),
            'style-changed', () => this._clamp(),
            this);

        this._themeContext.connectObject(
            'notify::scale-factor', () => {
                this._syncPadding();
                this._clamp();
            }, this);
        Main.layoutManager.connectObject(
            'monitors-changed', () => this._clamp(), this);
        global.display.connectObject(
            'workareas-changed', () => this._clamp(), this);
        Main.layoutManager.panelBox.connectObject(
            'transitions-completed', () => {
                if (menu._boxPointer.visible)
                    this._clamp();
            },
            'notify::visible', () => {
                if (menu._boxPointer.visible)
                    this._clamp();
            },
            'notify::height', () => {
                if (menu._boxPointer.visible)
                    this._clamp();
            },
            this);
        menu.connectObject('open-state-changed', (_m, isOpen) => {
            // Recomputed per open like the shell does with its own ceiling,
            // and wound back on close so the menu never reopens halfway down
            // where it was left.
            if (isOpen) {
                this._syncPadding();
                this._clamp();
            } else {
                this._scrollView.vadjustment.remove_transition('value');
                this._scrollView.vadjustment.value = 0;
            }
        }, this);

        this._clamp();
    }

    /* ------------------------------- blur ------------------------------- */

    // Blur my Shell draws the blur of a submenu card in an actor of its own,
    // outside our scroll view: the card would fade at the edges and its blur
    // would not, leaving a hard square cut there instead of a fade. The popup
    // behind the card is blurred already, so the card goes without, and
    // stylesheet.css gives it the shade the blur did.
    _setBlurSkipped(actor, skipped) {
        const box = actor._delegate?.box;
        if (!box)
            return;

        // The class is only read when a surface is first seen, which for a
        // card may have been before we were enabled.
        const popupBlur = global.blur_my_shell?._popup;
        if (skipped) {
            box.add_style_class_name(BLUR_SKIP_CLASS);
            popupBlur?.destroy_blur?.(box);
        } else {
            box.remove_style_class_name(BLUR_SKIP_CLASS);
            if (popupBlur?.enabled)
                popupBlur.queue_try_blur?.(actor);
        }
    }

    /* ------------------------------ touch ------------------------------- */

    // Use the built-in pan when St.ScrollView provides one. Older shells
    // can expose Clutter.PanGesture without installing it on scroll views.
    // In both cases, leave the gesture to TouchUp when the menu fits or
    // cannot scroll further in the direction of the swipe.
    _setupTouchScrolling() {
        if (typeof this._scrollView.set_touch_scrolling === 'function')
            this._scrollView.set_touch_scrolling(true);

        if (!Clutter.PanGesture)
            return;

        const pan = this._scrollView.get_action?.('StScrollView pan') ??
            this._scrollView.get_actions?.().find(
                a => a instanceof Clutter.PanGesture) ?? null;
        if (!pan) {
            this._panGesture = this._addTouchPan(this._scrollView, 'qs-scroll-menu-pan');
            return;
        }

        this._panGesture = pan;
        pan.connectObject(
            'should-handle-sequence', (_g, event) => this._shouldHandleScrollTouch(event, this._scrollView),
            'may-recognize', () => this._canPanScroll(pan),
            this);
    }

    _hasScrollRange() {
        const adj = this._scrollView?.vadjustment;
        return Boolean(adj && adj.upper - adj.page_size > SCROLL_EPSILON);
    }

    _shouldHandleScrollTouch(event, boundary) {
        if (!this._hasScrollRange())
            return false;

        if (event) {
            const [x, y] = event.get_coords();
            const target = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
            for (let a = target; a && a !== boundary; a = a.get_parent()) {
                if (a instanceof Slider)
                    return false;
            }
        }

        return true;
    }

    _canPanScroll(pan) {
        const adj = this._scrollView?.vadjustment;
        if (!adj)
            return false;

        const maxScroll = adj.upper - adj.page_size;
        if (maxScroll <= SCROLL_EPSILON)
            return false;

        const delta = typeof pan.get_accumulated_delta_abs === 'function'
            ? pan.get_accumulated_delta_abs()
            : pan.get_accumulated_delta();
        const dx = delta.get_x();
        const dy = delta.get_y();

        // Let horizontal drags (such as sliders) pass through.
        if (Math.abs(dy) <= Math.abs(dx))
            return false;

        // Finger moving up (dy < 0) scrolls down toward the bottom;
        // finger moving down (dy > 0) scrolls up toward the top.
        if (dy < 0)
            return adj.value < maxScroll - SCROLL_EPSILON;
        if (dy > 0)
            return adj.value > adj.lower + SCROLL_EPSILON;

        return false;
    }

    /* ------------------------------- wheel ------------------------------ */

    // Everything the popup is handed, on the way down. Only scrolls are of
    // interest, and only those no one under the pointer has a better claim to.
    _onCapturedEvent(event) {
        if (event.type() !== Clutter.EventType.SCROLL)
            return Clutter.EVENT_PROPAGATE;

        const delta = this._scrollDelta(event);
        // Horizontal, or a direction St itself would not act on.
        if (delta === 0)
            return Clutter.EVENT_PROPAGATE;

        // Whatever sits under the pointer keeps its own wheel if turning it
        // there means something: the volume and brightness sliders, and the
        // scroll view a long submenu list carries. Walked from the target
        // upwards and stopped at our own view, so only what is *nearer* the
        // pointer than the menu-wide scroll wins.
        const [x, y] = event.get_coords();
        const target = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
        for (let a = target; a && a !== this._scrollView && a !== this._overlayView; a = a.get_parent()) {
            // A slider always wants its wheel: turning it there sets a value.
            // A nested scroll view -- a long list inside a submenu -- only
            // wants it while it has somewhere to go. One that has reached its
            // end, or never had a range at all, would otherwise swallow the
            // wheel and leave the menu behind it motionless, which is the
            // same dead feel this extension exists to remove.
            if (a instanceof Slider)
                return Clutter.EVENT_PROPAGATE;

            // Turned from here rather than left to the view: with one list
            // inside another, the inner one would get the event first and
            // swallow it even at its end.
            if (a instanceof St.ScrollView && a.enable_mouse_scrolling &&
                this._canScroll(a.vadjustment, delta))
                return this._onScroll(event, a.vadjustment, delta);
        }

        return this._onScroll(event, this._scrollView.vadjustment, delta);
    }

    // How far, and which way, the event turns vertically. Zero for not at all.
    _scrollDelta(event) {
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.SMOOTH:
            return event.get_scroll_delta()[1];
        case Clutter.ScrollDirection.UP:
            return -1;
        case Clutter.ScrollDirection.DOWN:
            return 1;
        default:
            return 0;
        }
    }

    _canScroll(adj, delta) {
        return delta < 0
            ? adj.value > adj.lower + SCROLL_EPSILON
            : adj.value < adj.upper - adj.page_size - SCROLL_EPSILON;
    }

    // Deliberately the same arithmetic st_scroll_view_scroll_event does, by
    // calling the same function on the adjustment, so that a notch moves
    // things by the same amount wherever the pointer happens to be.
    _onScroll(event, adj, delta) {
        // One notch of a wheel arrives twice: once as the discrete event and
        // once as the smooth one mutter synthesises beside it. Acting on both
        // scrolls the menu at double speed, so the emulated one is swallowed
        // and not acted on -- which is what st_scroll_view_scroll_event does
        // with it, two lines into the same function.
        if (!event.is_pointer_emulated())
            adj.adjust_for_scroll_event(delta);

        return Clutter.EVENT_STOP;
    }

    /* ------------------------------ submenus ---------------------------- */

    // Submenu actors come and go as extensions add and remove toggles, so
    // this follows the overlay's children rather than taking one snapshot.
    _watchSubmenus(overlay) {
        for (const actor of overlay)
            this._watchSubmenu(actor);

        overlay.connectObject(
            'child-added', (_o, actor) => this._watchSubmenu(actor),
            'child-removed', (_o, actor) => this._unwatchSubmenu(actor),
            this);
    }

    // The second place a wheel has to be caught, and the one that took longest
    // to find. An open submenu takes the grab, and under a grab mutter starts
    // delivery at the grabbed actor rather than at the top of the tree -- so
    // every listener above this one, the box pointer's included, stops seeing
    // scroll events the moment a submenu is up. Measured: with a submenu open
    // and 250px of range to move, not one listener on the way down fired, and
    // the menu sat still. There is no single ancestor that catches both cases,
    // because which actor is the grab root is exactly what changes; so both
    // roots are listened on.
    _watchSubmenu(actor) {
        this._setBlurSkipped(actor, true);
        actor.connectObject(
            'captured-event', (_a, event) => this._onCapturedEvent(event), this);

        if (!Clutter.PanGesture)
            return;

        // The submenu holds its own grab, so drags here never reach the grid.
        this._submenuPanGestures.set(actor, this._addTouchPan(actor, 'qs-scroll-submenu-pan'));
    }

    _addTouchPan(actor, name) {
        const pan = new Clutter.PanGesture({
            pan_axis: Clutter.PanAxis.Y,
        });
        pan.connectObject(
            'should-handle-sequence', (_g, event) => event?.type() === Clutter.EventType.TOUCH_BEGIN &&
                this._shouldHandleScrollTouch(event, actor),
            'may-recognize', () => this._canPanScroll(pan),
            'recognize', () => this._scrollView?.vadjustment?.remove_transition('value'),
            'pan-update', () => this._onTouchPanUpdate(pan),
            'end', () => this._onTouchPanEnd(pan),
            this);
        actor.add_action_full(name, Clutter.EventPhase.BUBBLE, pan);
        return pan;
    }

    _unwatchSubmenu(actor) {
        actor.disconnectObject(this);

        const pan = this._submenuPanGestures.get(actor);
        if (pan) {
            pan.disconnectObject(this);
            actor.remove_action(pan);
            this._submenuPanGestures.delete(actor);
        }
    }

    _onTouchPanUpdate(pan) {
        const adj = this._scrollView?.vadjustment;
        if (!adj)
            return;

        // Use stage coordinates because scrolling also moves submenu actors.
        const delta = typeof pan.get_delta_abs === 'function'
            ? pan.get_delta_abs()
            : pan.get_delta();
        const maxScroll = Math.max(adj.lower, adj.upper - adj.page_size);
        adj.value = Math.max(adj.lower, Math.min(maxScroll, adj.value - delta.get_y()));
    }

    _onTouchPanEnd(pan) {
        const adj = this._scrollView?.vadjustment;
        if (!adj || typeof pan.get_velocity_abs !== 'function')
            return;

        // Clutter.PanGesture velocity is in stage pixels per millisecond.
        const vy = pan.get_velocity_abs().get_y();
        if (Math.abs(vy) < 0.1)
            return;

        const maxScroll = Math.max(adj.lower, adj.upper - adj.page_size);
        const target = Math.max(adj.lower, Math.min(maxScroll, adj.value - vy * 150));
        if (Math.abs(target - adj.value) < 1)
            return;

        adj.ease(target, {
            duration: 250,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    /* ------------------------------ scroll ------------------------------ */

    // Keep the mirror overlay scroll view locked to the grid's scroll range
    // and position so open submenu cards move in lockstep with their toggles
    // and fade smoothly at the top and bottom scrolled edges.
    _followScroll() {
        const adjustment = this._scrollView.vadjustment;
        const overlayAdj = this._overlayView.vadjustment;

        this._heightBinding = adjustment.bind_property(
            'upper', this._overlaySpacer, 'height',
            GObject.BindingFlags.SYNC_CREATE);

        const syncValue = () => {
            overlayAdj.value = adjustment.value;
        };

        adjustment.connectObject('notify::value', syncValue, this);
        overlayAdj.connectObject(
            'notify::upper', syncValue,
            'notify::page-size', syncValue,
            this);
        syncValue();
    }

    /* ------------------------------ padding ----------------------------- */

    // The popup's own vertical padding sits outside the scroll view, so
    // content was cut off that far short of the popup's edge. It moves inside,
    // onto the grid and its mirror, so content scrolls right up to the edge
    // and the gap is still there at either end. A side where another
    // extension has a row of its own in the box keeps its padding.
    _syncPadding() {
        const { box, _grid: grid, _overlay: overlay } = this._menu;

        box.style = this._boxStyle;
        const node = box.get_theme_node();
        const children = box.get_children().filter(c => c.visible);
        const top = children[0] === this._scrollView
            ? node.get_padding(St.Side.TOP) : 0;
        const bottom = children[children.length - 1] === this._scrollView
            ? node.get_padding(St.Side.BOTTOM) : 0;

        const extend = (style, ...rules) => [
            style?.trim().replace(/;$/, ''), ...rules,
        ].filter(Boolean).join('; ') || null;

        box.style = extend(this._boxStyle,
            top && 'padding-top: 0', bottom && 'padding-bottom: 0');
        // As CSS and not as actor properties: St resets an St.Widget's margins
        // from its theme node on every style change. Theme node lengths are
        // physical pixels and CSS ones logical, hence the scale factor.
        const scale = this._themeContext.scale_factor || 1;
        grid.style = extend(this._gridStyle,
            top && `margin-top: ${top / scale}px`,
            bottom && `margin-bottom: ${bottom / scale}px`);
        // Submenus are placed by their toggle's position in the grid, so the
        // overlay has to start where the grid does. Translate rather than pad
        // _overlayStack (which shrinks St.Viewport's clip and page_size) or
        // add a margin on overlay (which feeds into the grid's placeholder).
        overlay.translation_y = this._overlayTranslationY + top;
    }

    // Done once the allocation has settled, as the shell does for its own.
    _syncOverlayY() {
        if (this._overlayYLaterId)
            return;

        this._overlayYLaterId = global.compositor.get_laters().add(
            Meta.LaterType.BEFORE_REDRAW, () => {
                this._overlayYLaterId = 0;
                if (this._scrollView) {
                    this._overlayY.offset =
                        this._scrollView.apply_relative_transform_to_point(
                            this._menu._boxPointer, new Graphene.Point3D()).y;
                }
                return GLib.SOURCE_REMOVE;
            });
    }

    /* ------------------------------- clamp ------------------------------ */

    // What actually makes the thing scroll: a scroll view scrolls only when
    // something bounds its height, and nothing here does. The ceiling goes on
    // the BoxPointer rather than on the view because BoxPointer's
    // vfunc_get_preferred_height ends in themeNode.adjust_preferred_height,
    // so the figure it reads covers the whole popup, arrow and borders
    // included, and there is no chrome left over to guess at.
    _clamp() {
        if (!this._scrollView)
            return;

        const { _boxPointer: boxPointer, sourceActor } = this._menu;
        const sourceIsAllocated = sourceActor?.mapped && sourceActor.has_allocation();
        let monitorIndex = sourceIsAllocated
            ? Main.layoutManager.findIndexForActor(sourceActor)
            : Main.layoutManager.primaryIndex;
        if (monitorIndex < 0)
            monitorIndex = Main.layoutManager.primaryIndex;

        const workArea = Main.layoutManager.getWorkAreaForMonitor(monitorIndex);
        if (workArea.height <= 0)
            return;

        const monitor = Main.layoutManager.monitors[monitorIndex] ?? workArea;
        const scale = this._themeContext.scale_factor || 1;
        const edgeMargin = EDGE_MARGIN * scale;

        const themeNode = boxPointer.peek_theme_node();
        const gap = themeNode ? themeNode.get_length('-boxpointer-gap') : 0;
        const verticalChrome =
            boxPointer.margin_top + boxPointer.margin_bottom +
            (themeNode
                ? themeNode.get_vertical_padding() +
                  themeNode.get_border_width(St.Side.TOP) +
                  themeNode.get_border_width(St.Side.BOTTOM)
                : 0);

        const workBottom = workArea.y + workArea.height;
        let availHeight = workArea.height;

        if (sourceIsAllocated) {
            const sourceExtents = sourceActor.get_transformed_extents();
            const sourceTop = sourceExtents.get_top_left().y;
            const sourceBottom = sourceExtents.get_bottom_right().y;

            switch (boxPointer.arrowSide) {
            case St.Side.TOP: {
                // BoxPointer._reposition places the popup at sourceBottom + gap.
                // With auto-hiding panels (e.g. Hide Top Bar), workArea starts
                // at monitor.y while the revealed panel still sits above the
                // popup, so subtracting the panel's resting bottom keeps the
                // container from extending past the bottom edge of the screen.
                const { panelBox } = Main.layoutManager;
                const panelBottom =
                    panelBox.visible && panelBox.contains(sourceActor) &&
                    panelBox.height > 0 && workArea.y <= monitor.y
                        ? monitor.y + panelBox.height
                        : workArea.y;
                const popupTop = Math.max(workArea.y, sourceBottom + gap, panelBottom + gap);
                availHeight = workBottom - popupTop;
                break;
            }
            case St.Side.BOTTOM: {
                const popupBottom = Math.min(workBottom, sourceTop - gap);
                availHeight = popupBottom - workArea.y;
                break;
            }
            default:
                break;
            }
        }

        // The work area is in physical pixels and a CSS length is a logical
        // one, so the scale factor has to come back out before this is
        // written into a style. Floor rather than round so fractional values
        // never push the popup a pixel past the screen edge.
        const maxHeight = Math.floor((availHeight - verticalChrome - edgeMargin) / scale);

        // A zero-height work area is not hypothetical: the shell hands one
        // out before the first monitor has landed. The ceiling computed from
        // it comes out negative, and a negative max-height collapses the
        // popup to its bare arrow. Leave the last good one standing; the
        // monitors-changed that follows recomputes it.
        if (maxHeight <= 0 || maxHeight === this._lastMaxHeight)
            return;

        this._lastMaxHeight = maxHeight;
        const trimmed = this._boxPointerStyle?.trim();
        const baseStyle = trimmed
            ? (trimmed.endsWith(';') ? `${trimmed} ` : `${trimmed}; `)
            : '';
        boxPointer.style = `${baseStyle}max-height: ${maxHeight}px;`;
    }

    /* ------------------------------ revert ------------------------------ */

    // The Quick Settings menu outlives the extension: it is the shell's, and
    // it is still there after disable(). So this has to be exact, not merely
    // close, and it runs in reverse order of apply().
    revert() {
        if (!this._scrollView)
            return;

        const menu = this._menu;
        const { box, _grid: grid, _overlay: overlay } = menu;

        menu.disconnectObject(this);
        menu._boxPointer.disconnectObject(this);
        menu._boxPointer.bin.disconnectObject(this);
        box.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        Main.layoutManager.panelBox.disconnectObject(this);
        global.display.disconnectObject(this);
        this._themeContext.disconnectObject(this);

        if (this._overlayYLaterId) {
            global.compositor.get_laters().remove(this._overlayYLaterId);
            this._overlayYLaterId = 0;
        }

        if (this._panGesture) {
            this._panGesture.disconnectObject(this);
            this._panGesture = null;
        }

        for (const actor of overlay) {
            this._unwatchSubmenu(actor);
            this._setBlurSkipped(actor, false);
        }
        for (const [actor, pan] of this._submenuPanGestures) {
            pan.disconnectObject(this);
            actor.remove_action(pan);
        }
        this._submenuPanGestures.clear();

        overlay.disconnectObject(this);
        this._scrollView.vadjustment.remove_transition('value');
        this._scrollView.vadjustment.disconnectObject(this);
        this._overlayView.vadjustment.disconnectObject(this);
        this._scrollView.disconnectObject(this);
        this._heightBinding?.unbind();

        // Pull the overlay out and restore its original constraints by
        // identity before destroying the mirror scroll view.
        this._overlayStack.remove_child(overlay);
        for (const constraint of this._overlayConstraints ?? []) {
            this._overlayView.remove_constraint(constraint);
            overlay.add_constraint(constraint);
        }
        if (this._overlayLayout)
            overlay.set(this._overlayLayout);
        overlay.translation_y = this._overlayTranslationY;
        menu.actor.remove_child(this._overlayView);
        this._overlayView.destroy();   // and the now-empty stack + spacer with it
        menu.actor.insert_child_at_index(overlay, this._overlayIndex);

        // The grid is pulled out before the view goes: destroying a
        // ScrollView takes everything still inside it with it, and of the two
        // actors in there only the stack is ours.
        this._stack.remove_child(grid);
        box.remove_child(this._scrollView);
        this._scrollView.destroy();   // and the now-empty stack with it

        box.insert_child_at_index(grid, this._gridIndex);
        menu._boxPointer.style = this._boxPointerStyle;
        box.style = this._boxStyle;
        grid.style = this._gridStyle;

        this._scrollView = null;
        this._stack = null;
        this._overlayView = null;
        this._overlayStack = null;
        this._overlaySpacer = null;
        this._heightBinding = null;
        this._themeContext = null;
        this._gridIndex = -1;
        this._overlayIndex = -1;
        this._overlayConstraints = null;
        this._overlayLayout = null;
        this._boxPointerStyle = null;
        this._lastMaxHeight = null;
        this._boxStyle = null;
        this._gridStyle = null;
        this._overlayTranslationY = 0;
        this._overlayY = null;
        this._menu = null;
    }
}
